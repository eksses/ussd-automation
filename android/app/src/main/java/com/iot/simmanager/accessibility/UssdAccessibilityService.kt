package com.iot.simmanager.accessibility

import android.accessibilityservice.AccessibilityService
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import com.iot.simmanager.data.remote.models.UssdExecutionResult
import com.iot.simmanager.utils.AppLogger
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Unattended multi-layer USSD Accessibility Engine (v2.1):
 * - Zero overhead when idle (immediate return when no active session).
 * - Multi-window interactive scan (`windows` + `rootInActiveWindow`) so overlaid USSD
 *   dialogs on Samsung, Xiaomi/MIUI, Oppo, Realme, and Vivo are reliably detected.
 * - Detects ProgressBar transient spinners and skips them instead of false-completing.
 * - Auto-selects SIM in OEM dual-SIM picker dialogs when `simSlot` is specified.
 * - Focuses EditText before `ACTION_SET_TEXT` and clicks at most one Send button.
 * - Exposes `prepareHomeScreen()` and `dismissStaleDialogs()` for 0-human server phones.
 */
class UssdAccessibilityService : AccessibilityService() {

    private val tag = "UssdA11y"

    private var serviceScope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var stepJob: Job? = null
    private val processingEvent = AtomicBoolean(false)

    @Volatile private var lastStepActionAtMs: Long = 0L
    @Volatile private var lastObservedText: String = ""
    @Volatile private var lastObservedSessionId: String = ""
    @Volatile private var retryCountForStep: Int = 0
    @Volatile private var simPickerHandledForSession: String = ""

    // Keep Send labels distinct from Dismiss labels so dismiss never triggers Send
    private val sendLabels = listOf(
        "send", "reply", "submit", "next", "confirm", "yes",
        "পাঠান", "উত্তর"
    )
    private val sendFallbackLabels = listOf("ok", "ঠিক আছে")
    private val dismissLabels = listOf(
        "cancel", "close", "dismiss", "done", "ok",
        "বাতিল", "বন্ধ", "ঠিক আছে"
    )
    private val carrierErrorPatterns = listOf(
        "connection problem or invalid mmi code",
        "invalid mmi code",
        "invalid input",
        "wrong pin",
        "incorrect pin",
        "insufficient balance",
        "insufficient fund",
        "not enough balance",
        "service unavailable",
        "service is temporarily unavailable",
        "session expired",
        "session timed out",
        "transaction failed",
        "request failed",
        "unable to process",
        "invalid option",
        "wrong menu",
        "error performing request"
    )

    override fun onServiceConnected() {
        super.onServiceConnected()
        serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        AccessibilityStateManager.attachService(this)
        AppLogger.i(tag, "Accessibility service bound", localOnly = true)
    }

    override fun onUnbind(intent: Intent?): Boolean {
        stepJob?.cancel()
        stepJob = null
        processingEvent.set(false)
        AccessibilityStateManager.attachService(null)
        AppLogger.w(tag, "Accessibility service unbound", localOnly = true)
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        stepJob?.cancel()
        serviceScope.cancel()
        AccessibilityStateManager.attachService(null)
        super.onDestroy()
    }

    override fun onInterrupt() {
        stepJob?.cancel()
        processingEvent.set(false)
    }

    /**
     * Dismisses notification shade (API 31+), closes any leftover USSD popup,
     * and navigates cleanly to the Android Home screen before multi-layer USSD.
     */
    fun prepareHomeScreen() {
        runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                performGlobalAction(GLOBAL_ACTION_DISMISS_NOTIFICATION_SHADE)
            }
            dismissStaleUssdDialog()
            performGlobalAction(GLOBAL_ACTION_HOME)
        }
    }

    fun goHome() {
        runCatching { performGlobalAction(GLOBAL_ACTION_HOME) }
    }

    /** Closes any stale telephony/USSD dialog left open on screen. */
    fun dismissStaleUssdDialog(): Boolean {
        val candidate = findBestDialogRoot(null) ?: return false
        return try {
            val pkg = candidate.packageName?.toString().orEmpty().lowercase()
            if (pkg.contains("phone") || pkg.contains("telecom") || pkg.contains("stk")) {
                clickMatchingButton(candidate, dismissLabels, isPositive = false)
            } else {
                false
            }
        } finally {
            safeRecycle(candidate)
        }
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        val session = AccessibilityStateManager.activeSession ?: return
        if (event == null || session.completion.isCompleted) return

        val type = event.eventType
        if (type != AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED &&
            type != AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED
        ) {
            return
        }

        val pkg = event.packageName?.toString().orEmpty().lowercase()
        val cls = event.className?.toString().orEmpty().lowercase()
        if (!looksLikeTelephonyOrDialog(pkg, cls)) return

        if (lastObservedSessionId != session.executionId) {
            lastObservedSessionId = session.executionId
            lastObservedText = ""
            lastStepActionAtMs = 0L
            retryCountForStep = 0
            simPickerHandledForSession = ""
        }

        val now = System.currentTimeMillis()
        if (now - session.startedAtMs < 250L) return

        val root = findBestDialogRoot(event) ?: return
        try {
            val extracted = extractDialogText(root)
            val hasInputField = hasEditableField(root)
            val hasButtons = hasAnyButton(root)

            // Skip transient loading / ProgressBar spinner dialogs
            if (extracted.isBlank() || isProgressSpinnerText(extracted) ||
                (hasProgressBar(root) && !hasInputField && !hasButtons)
            ) {
                return
            }

            // Auto-handle OEM Dual-SIM chooser popup if it interrupts dialing
            val wantedSlot = session.simSlot
            if (wantedSlot != null && wantedSlot >= 0 &&
                simPickerHandledForSession != session.executionId &&
                !hasInputField &&
                looksLikeSimChooser(extracted)
            ) {
                if (clickSimChoice(root, wantedSlot)) {
                    simPickerHandledForSession = session.executionId
                    AppLogger.i(tag, "Selected SIM ${wantedSlot + 1} from chooser dialog", localOnly = true)
                    return
                }
            }

            val currentIdx = session.stepIndex.get()

            // Respect cooldown after submitting a step so we don't act on the previous stale dialog
            if (lastStepActionAtMs > 0 &&
                now - lastStepActionAtMs < session.stepCooldownMs &&
                extracted == lastObservedText
            ) {
                return
            }

            // Interactive steps remaining
            if (currentIdx < session.steps.size) {
                if (!hasInputField) {
                    if (now - session.startedAtMs >= session.gracePeriodMs &&
                        (lastStepActionAtMs == 0L || now - lastStepActionAtMs >= session.settlingDelayMs)
                    ) {
                        if (session.dismissAfterUssd) clickMatchingButton(root, dismissLabels, isPositive = false)
                        AccessibilityStateManager.completeSession(
                            session.executionId,
                            UssdExecutionResult.Failure(
                                "Menu ended before step ${currentIdx + 1}: $extracted",
                                "failed"
                            )
                        )
                    }
                    return
                }

                // Avoid double-submitting identical prompt
                if (extracted == lastObservedText && retryCountForStep == 0 && lastStepActionAtMs > 0) {
                    return
                }

                if (!processingEvent.compareAndSet(false, true)) return
                val stepValue = session.steps[currentIdx]
                lastObservedText = extracted

                stepJob?.cancel()
                stepJob = serviceScope.launch {
                    try {
                        if (session.settlingDelayMs > 0) delay(session.settlingDelayMs)
                        if (AccessibilityStateManager.activeSession?.executionId != session.executionId) return@launch

                        val freshRoot = findBestDialogRoot(null)
                        if (freshRoot == null) {
                            handleInputRetry(session, "USSD dialog disappeared before step ${currentIdx + 1}")
                            return@launch
                        }
                        try {
                            val typed = setEditTextValue(freshRoot, stepValue)
                            if (!typed) {
                                handleInputRetry(session, "Could not enter input for step ${currentIdx + 1}")
                                return@launch
                            }
                            delay(session.stepInputDelayMs)
                            val clicked = clickMatchingButton(freshRoot, sendLabels, isPositive = true) ||
                                clickMatchingButton(freshRoot, sendFallbackLabels, isPositive = true)
                            if (!clicked) {
                                handleInputRetry(session, "Could not tap Send for step ${currentIdx + 1}")
                                return@launch
                            }
                            retryCountForStep = 0
                            lastStepActionAtMs = System.currentTimeMillis()
                            val nextStep = session.stepIndex.incrementAndGet()
                            session.onStepProgress?.invoke("Step $nextStep/${session.steps.size}")
                        } finally {
                            safeRecycle(freshRoot)
                        }
                    } finally {
                        processingEvent.set(false)
                    }
                }
                return
            }

            // All steps submitted (or single-shot): capture final dialog response immediately
            if (lastStepActionAtMs > 0 && now - lastStepActionAtMs < session.settlingDelayMs) {
                return
            }
            if (extracted == lastObservedText && lastStepActionAtMs > 0 &&
                now - lastStepActionAtMs < session.gracePeriodMs
            ) {
                return
            }

            if (session.dismissAfterUssd) {
                clickMatchingButton(root, dismissLabels, isPositive = false)
            }
            val finalResult = if (isCarrierErrorText(extracted)) {
                UssdExecutionResult.Failure(extracted, "failed")
            } else {
                UssdExecutionResult.Success(extracted)
            }
            AccessibilityStateManager.completeSession(session.executionId, finalResult)
        } finally {
            safeRecycle(root)
        }
    }

    /**
     * Checks `windows` (interactive overlay windows on Samsung/Xiaomi/MIUI/Oppo)
     * in addition to `rootInActiveWindow` and `event.source`.
     */
    private fun findBestDialogRoot(event: AccessibilityEvent?): AccessibilityNodeInfo? {
        val active = rootInActiveWindow
        if (active != null) {
            val activePkg = active.packageName?.toString().orEmpty().lowercase()
            if (activePkg.contains("phone") || activePkg.contains("telecom") || activePkg.contains("stk")) {
                return active
            }
        }

        // Scan interactive windows for overlaid telephony/USSD dialog
        val allWindows = runCatching { windows }.getOrNull().orEmpty()
        for (win in allWindows) {
            val winRoot = runCatching { win.root }.getOrNull() ?: continue
            val pkg = winRoot.packageName?.toString().orEmpty().lowercase()
            if (pkg != packageName.lowercase() &&
                (pkg.contains("phone") || pkg.contains("telecom") || pkg.contains("stk") ||
                    (pkg == "android" && (hasEditableField(winRoot) || hasAnyButton(winRoot))))
            ) {
                safeRecycle(active)
                return winRoot
            }
            safeRecycle(winRoot)
        }

        if (active != null) return active
        return event?.source
    }

    private fun handleInputRetry(session: ActiveUssdSession, reason: String) {
        retryCountForStep += 1
        AppLogger.w(tag, "$reason ($retryCountForStep/3)")
        if (retryCountForStep >= 3) {
            AccessibilityStateManager.completeSession(
                session.executionId,
                UssdExecutionResult.Failure(reason, "failed")
            )
        }
    }

    private fun looksLikeTelephonyOrDialog(pkg: String, cls: String): Boolean {
        if (pkg == packageName.lowercase()) return false
        val phonePkg = pkg.contains("phone") ||
            pkg.contains("telecom") ||
            pkg.contains("dialer") ||
            pkg.contains("incallui") ||
            pkg.contains("stk") ||
            pkg == "android" ||
            pkg == "com.android.systemui"
        val dialogCls = cls.contains("dialog") || cls.contains("ussd") || cls.contains("alert")
        return phonePkg || dialogCls
    }

    private fun looksLikeSimChooser(text: String): Boolean {
        val lower = text.lowercase()
        return (lower.contains("choose sim") || lower.contains("select sim") || lower.contains("call with") ||
            lower.contains("sim for this call")) &&
            (lower.contains("sim 1") || lower.contains("sim1") || lower.contains("sim 2") || lower.contains("sim2"))
    }

    private fun clickSimChoice(root: AccessibilityNodeInfo, simSlot: Int): Boolean {
        val targets = listOf("sim ${simSlot + 1}", "sim${simSlot + 1}")
        for (label in targets) {
            val matches = root.findAccessibilityNodeInfosByText(label) ?: continue
            var clicked = false
            try {
                for (m in matches) {
                    if (clicked) break
                    var cur: AccessibilityNodeInfo? = m
                    var depth = 0
                    while (cur != null && depth < 4) {
                        if (cur.isClickable && cur.isEnabled) {
                            clicked = cur.performAction(AccessibilityNodeInfo.ACTION_CLICK)
                            break
                        }
                        val parent = cur.parent
                        if (cur !== m) safeRecycle(cur)
                        cur = parent
                        depth++
                    }
                    if (cur != null && cur !== m) safeRecycle(cur)
                }
            } finally {
                for (m in matches) safeRecycle(m)
            }
            if (clicked) return true
        }
        return false
    }

    private fun isProgressSpinnerText(text: String): Boolean {
        val lower = text.trim().lowercase()
        return lower == "ussd code running..." ||
            lower == "ussd code running…" ||
            lower == "please wait..." ||
            lower == "please wait…" ||
            lower == "sending..." ||
            lower == "sending…" ||
            lower == "running..." ||
            lower == "phone"
    }

    private fun hasProgressBar(node: AccessibilityNodeInfo, depth: Int = 0): Boolean {
        if (depth > 10) return false
        val cls = node.className?.toString().orEmpty()
        if (cls.contains("ProgressBar", ignoreCase = true)) return true
        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            try {
                if (hasProgressBar(child, depth + 1)) return true
            } finally {
                safeRecycle(child)
            }
        }
        return false
    }

    private fun hasAnyButton(node: AccessibilityNodeInfo, depth: Int = 0): Boolean {
        if (depth > 12) return false
        val cls = node.className?.toString().orEmpty()
        if (cls.endsWith("Button", ignoreCase = true) && node.isClickable && node.isEnabled) return true
        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            try {
                if (hasAnyButton(child, depth + 1)) return true
            } finally {
                safeRecycle(child)
            }
        }
        return false
    }

    private fun extractDialogText(root: AccessibilityNodeInfo): String {
        val parts = mutableListOf<String>()
        val buttonTexts = mutableSetOf<String>()
        collectTexts(root, parts, buttonTexts, depth = 0)
        return parts
            .map { it.trim() }
            .filter { it.isNotEmpty() && it.lowercase() !in buttonTexts }
            .distinct()
            .joinToString("\n")
            .trim()
    }

    private fun collectTexts(
        node: AccessibilityNodeInfo,
        parts: MutableList<String>,
        buttonTexts: MutableSet<String>,
        depth: Int
    ) {
        if (depth > 12) return
        val cls = node.className?.toString().orEmpty()
        val txt = node.text?.toString()?.trim().orEmpty()
        if (cls.endsWith("Button", ignoreCase = true)) {
            if (txt.isNotEmpty()) buttonTexts.add(txt.lowercase())
        } else if (cls.endsWith("TextView", ignoreCase = true) && !node.isEditable) {
            if (txt.isNotEmpty()) parts.add(txt)
        }
        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            try {
                collectTexts(child, parts, buttonTexts, depth + 1)
            } finally {
                safeRecycle(child)
            }
        }
    }

    private fun hasEditableField(node: AccessibilityNodeInfo, depth: Int = 0): Boolean {
        if (depth > 12) return false
        val cls = node.className?.toString().orEmpty()
        if (node.isEditable || cls.endsWith("EditText", ignoreCase = true)) return true
        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            try {
                if (hasEditableField(child, depth + 1)) return true
            } finally {
                safeRecycle(child)
            }
        }
        return false
    }

    private fun setEditTextValue(node: AccessibilityNodeInfo, value: String, depth: Int = 0): Boolean {
        if (depth > 12) return false
        val cls = node.className?.toString().orEmpty()
        if (node.isEditable || cls.endsWith("EditText", ignoreCase = true)) {
            node.performAction(AccessibilityNodeInfo.ACTION_FOCUS)
            val args = Bundle().apply {
                putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, value)
            }
            if (node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)) {
                return true
            }
            // Retry once after clicking the input field (required on a few OEM ROMs)
            node.performAction(AccessibilityNodeInfo.ACTION_CLICK)
            return node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
        }
        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            try {
                if (setEditTextValue(child, value, depth + 1)) return true
            } finally {
                safeRecycle(child)
            }
        }
        return false
    }

    private fun isCarrierErrorText(text: String): Boolean {
        val lower = text.lowercase()
        return carrierErrorPatterns.any { lower.contains(it) }
    }

    private fun clickMatchingButton(
        root: AccessibilityNodeInfo,
        labels: List<String>,
        isPositive: Boolean
    ): Boolean {
        for (label in labels) {
            val matches = root.findAccessibilityNodeInfosByText(label) ?: continue
            var clicked = false
            try {
                for (candidate in matches) {
                    if (clicked) break
                    val txt = candidate.text?.toString()?.trim()?.lowercase().orEmpty()
                    val isBtn = candidate.className?.toString()?.endsWith("Button", ignoreCase = true) == true
                    if ((isBtn || candidate.isClickable) && candidate.isEnabled && txt == label.lowercase()) {
                        clicked = candidate.performAction(AccessibilityNodeInfo.ACTION_CLICK)
                    }
                }
            } finally {
                for (m in matches) safeRecycle(m)
            }
            if (clicked) return true
        }
        return clickButtonRecursive(root, labels, isPositive, depth = 0)
    }

    private fun clickButtonRecursive(
        node: AccessibilityNodeInfo,
        labels: List<String>,
        isPositive: Boolean,
        depth: Int
    ): Boolean {
        if (depth > 12) return false
        val cls = node.className?.toString().orEmpty()
        if (cls.endsWith("Button", ignoreCase = true) && node.isClickable && node.isEnabled) {
            val txt = node.text?.toString()?.trim()?.lowercase().orEmpty()
            val resId = node.viewIdResourceName.orEmpty().lowercase()
            val matchesId = if (isPositive) {
                resId.endsWith("button1") || resId.endsWith("send")
            } else {
                resId.endsWith("button2") || resId.endsWith("button3") || resId.endsWith("cancel")
            }
            if (matchesId || labels.any { txt == it.lowercase() }) {
                return node.performAction(AccessibilityNodeInfo.ACTION_CLICK)
            }
        }
        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            try {
                if (clickButtonRecursive(child, labels, isPositive, depth + 1)) return true
            } finally {
                safeRecycle(child)
            }
        }
        return false
    }

    private fun safeRecycle(node: AccessibilityNodeInfo?) {
        if (node == null) return
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            @Suppress("DEPRECATION")
            runCatching { node.recycle() }
        }
    }
}
