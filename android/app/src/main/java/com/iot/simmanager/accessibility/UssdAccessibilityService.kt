package com.iot.simmanager.accessibility

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.Path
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
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Smart Mode Multi-Layer USSD Accessibility Engine (v2.3):
 * - Runs a lightweight 250ms active watcher ONLY while a USSD session is active (zero battery
 *   when idle), so dropped OEM Accessibility events never stall a menu step.
 * - Explicit per-step state machine:
 *   dial -> wait for real popup -> wait for stable text -> enter option (with text verify +
 *   clipboard paste fallback) -> click Send -> wait for NEW popup (never reusing old prompt) -> repeat.
 * - Detects and skips transient loading spinners (`USSD code running...`, `ProgressBar`).
 * - Immediately fails early on carrier errors, early menu termination, unexpected popup close,
 *   or per-step popup stall timeout, and force-dismisses leftover dialogs (button + Back fallback).
 * - Supports non-secure swipe-up lockscreen unlock gesture (`performUnlockSwipe`) for OEM ROMs.
 */
class UssdAccessibilityService : AccessibilityService() {

    private val tag = "UssdA11y"

    private var serviceScope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var stepJob: Job? = null
    private var watcherJob: Job? = null
    private val processingStep = AtomicBoolean(false)

    // Per-session state machine fields (reset automatically when executionId changes)
    @Volatile private var trackedSessionId: String = ""
    @Volatile private var awaitingNewPopup: Boolean = false
    @Volatile private var submittedPromptNorm: String = ""
    @Volatile private var submittedAtMs: Long = 0L
    @Volatile private var sawSpinnerSinceSubmit: Boolean = false
    @Volatile private var dialogEverSeen: Boolean = false
    @Volatile private var lastDialogSeenAtMs: Long = 0L
    @Volatile private var stableCandidateNorm: String = ""
    @Volatile private var stableSinceMs: Long = 0L
    @Volatile private var retryCountForStep: Int = 0
    @Volatile private var simPickerHandled: Boolean = false
    @Volatile private var announcedMenuForStep: Int = -1

    private val sendLabels = listOf(
        "send", "reply", "submit", "next", "confirm", "yes",
        "পাঠান", "উত্তর", "নিশ্চিত"
    )
    private val sendFallbackLabels = listOf("ok", "ঠিক আছে")
    private val cancelOnlyLabels = listOf(
        "cancel", "close", "dismiss", "abort", "no", "back",
        "বাতিল", "বন্ধ", "না"
    )
    private val dismissLabels = listOf(
        "cancel", "close", "dismiss", "done", "ok",
        "বাতিল", "বন্ধ", "ঠিক আছে"
    )
    private val carrierErrorPatterns = listOf(
        "connection problem or invalid mmi code",
        "invalid mmi code",
        "mmi code cancelled",
        "ussd session terminated",
        "invalid input",
        "invalid entry",
        "wrong pin",
        "incorrect pin",
        "invalid pin",
        "insufficient balance",
        "insufficient fund",
        "not enough balance",
        "service unavailable",
        "service is temporarily unavailable",
        "network error",
        "external application down",
        "session expired",
        "session timed out",
        "transaction failed",
        "request failed",
        "unable to process",
        "invalid option",
        "wrong option",
        "wrong menu",
        "error performing request",
        "could not be completed",
        "ভুল পিন",
        "পর্যাপ্ত ব্যালেন্স নেই",
        "ব্যর্থ হয়েছে",
        "সেশন শেষ"
    )

    override fun onServiceConnected() {
        super.onServiceConnected()
        serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        AccessibilityStateManager.attachService(this)
        AppLogger.i(tag, "Accessibility service bound", localOnly = true)
        AccessibilityStateManager.activeSession?.let { startSessionWatcher(it) }
    }

    override fun onUnbind(intent: Intent?): Boolean {
        stopSessionWatcher()
        AccessibilityStateManager.attachService(null)
        AppLogger.w(tag, "Accessibility service unbound", localOnly = true)
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        stopSessionWatcher()
        serviceScope.cancel()
        AccessibilityStateManager.attachService(null)
        super.onDestroy()
    }

    override fun onInterrupt() {
        stepJob?.cancel()
        processingStep.set(false)
    }

    fun startSessionWatcher(session: ActiveUssdSession) {
        serviceScope.launch {
            resetSessionTracking(session.executionId)
            watcherJob?.cancel()
            watcherJob = serviceScope.launch {
                while (isActive) {
                    val active = AccessibilityStateManager.activeSession
                    if (active == null || active.executionId != session.executionId ||
                        active.completion.isCompleted || active.isCancelled.get()
                    ) {
                        break
                    }
                    runCatching { evaluateActiveSession(active, null) }
                    delay(250L)
                }
            }
        }
    }

    fun stopSessionWatcher() {
        watcherJob?.cancel()
        watcherJob = null
        stepJob?.cancel()
        stepJob = null
        processingStep.set(false)
    }

    private fun resetSessionTracking(executionId: String) {
        trackedSessionId = executionId
        awaitingNewPopup = false
        submittedPromptNorm = ""
        submittedAtMs = 0L
        sawSpinnerSinceSubmit = false
        dialogEverSeen = false
        lastDialogSeenAtMs = 0L
        stableCandidateNorm = ""
        stableSinceMs = 0L
        retryCountForStep = 0
        simPickerHandled = false
        announcedMenuForStep = -1
        processingStep.set(false)
        stepJob?.cancel()
        stepJob = null
    }

    /**
     * Performs a smooth bottom-to-top swipe gesture to dismiss non-secure swipe lockscreens
     * on OEM ROMs where KeyguardManager.requestDismissKeyguard() alone does not dismiss.
     */
    fun performUnlockSwipe(): Boolean {
        return runCatching {
            val dm = resources.displayMetrics
            val w = dm.widthPixels.toFloat().coerceAtLeast(320f)
            val h = dm.heightPixels.toFloat().coerceAtLeast(640f)
            val path = Path().apply {
                moveTo(w * 0.5f, h * 0.82f)
                lineTo(w * 0.5f, h * 0.22f)
            }
            val gesture = GestureDescription.Builder()
                .addStroke(GestureDescription.StrokeDescription(path, 0L, 280L))
                .build()
            dispatchGesture(gesture, null, null)
        }.getOrDefault(false)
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

    /** Closes any stale telephony/USSD dialog left open on screen (single pass). */
    fun dismissStaleUssdDialog(): Boolean {
        val candidate = findBestDialogRoot(null) ?: return false
        return try {
            val pkg = candidate.packageName?.toString().orEmpty().lowercase()
            if (isTelephonyPackage(pkg) || (pkg == "android" && hasAnyButton(candidate))) {
                clickMatchingButton(candidate, dismissLabels, isPositive = false)
            } else {
                false
            }
        } finally {
            safeRecycle(candidate)
        }
    }

    /**
     * Force-dismisses any active USSD popup with Cancel/OK button clicks + BACK fallback.
     * Used when force-closing, cancelling, or cleaning up after timeout.
     */
    fun forceDismissUssdDialogAsync(returnHome: Boolean = true) {
        serviceScope.launch {
            repeat(2) { attempt ->
                val clicked = runCatching { dismissStaleUssdDialog() }.getOrDefault(false)
                if (!clicked) {
                    val stillOpen = findBestDialogRoot(null)
                    val isDialog = stillOpen != null && run {
                        val pkg = stillOpen.packageName?.toString().orEmpty().lowercase()
                        val match = isTelephonyPackage(pkg) || (pkg == "android" && (hasAnyButton(stillOpen) || hasEditableField(stillOpen)))
                        safeRecycle(stillOpen)
                        match
                    }
                    if (isDialog) {
                        runCatching { performGlobalAction(GLOBAL_ACTION_BACK) }
                    } else if (attempt == 0) {
                        if (returnHome) goHome()
                        return@launch
                    }
                }
                delay(220L)
            }
            if (returnHome) goHome()
        }
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        val session = AccessibilityStateManager.activeSession ?: return
        if (event == null || session.completion.isCompleted || session.isCancelled.get()) return

        val type = event.eventType
        if (type != AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED &&
            type != AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED
        ) {
            return
        }

        val pkg = event.packageName?.toString().orEmpty().lowercase()
        val cls = event.className?.toString().orEmpty().lowercase()
        if (!looksLikeTelephonyOrDialog(pkg, cls)) return

        evaluateActiveSession(session, event)
    }

    private fun evaluateActiveSession(session: ActiveUssdSession, event: AccessibilityEvent?) {
        if (session.completion.isCompleted || session.isCancelled.get()) return
        if (trackedSessionId != session.executionId) {
            resetSessionTracking(session.executionId)
        }

        val now = System.currentTimeMillis()
        val currentIdx = session.stepIndex.get()
        val totalSteps = session.steps.size
        val stepLabel = if (totalSteps == 0) {
            session.ussdCode
        } else if (currentIdx < totalSteps) {
            "step ${currentIdx + 1}/$totalSteps"
        } else {
            "final response"
        }

        // Per-step stall timeout (auto-fails dead menus promptly instead of hanging forever)
        if (session.dialDispatched.get() &&
            !processingStep.get() &&
            now - session.lastProgressAtMs.get() >= session.perStepTimeoutMs
        ) {
            AppLogger.w(tag, "Smart Mode stall timeout waiting for $stepLabel (${session.perStepTimeoutMs / 1000}s)")
            forceDismissUssdDialogAsync(returnHome = false)
            AccessibilityStateManager.completeSession(
                session.executionId,
                UssdExecutionResult.Failure(
                    "Timed out waiting for USSD popup at $stepLabel (${session.perStepTimeoutMs / 1000}s).",
                    "timeout"
                )
            )
            return
        }

        if (now - session.startedAtMs < 250L) return

        val root = findBestDialogRoot(event)
        if (root == null) {
            // Detect if a live USSD popup disappeared mid-session without completing
            if (dialogEverSeen && !processingStep.get()) {
                val goneMs = now - lastDialogSeenAtMs
                val vanishLimit = if (currentIdx >= totalSteps && awaitingNewPopup) 6_500L else 4_500L
                if (goneMs >= vanishLimit) {
                    AppLogger.w(tag, "USSD popup closed unexpectedly while waiting for $stepLabel")
                    AccessibilityStateManager.completeSession(
                        session.executionId,
                        UssdExecutionResult.Failure(
                            "USSD dialog closed unexpectedly while waiting for $stepLabel.",
                            "failed"
                        )
                    )
                }
            }
            return
        }

        try {
            val extracted = extractDialogText(root)
            val norm = normalizeText(extracted)
            val hasInputField = hasEditableField(root)
            val hasButtons = hasAnyButton(root)
            val hasSpinner = hasProgressBar(root)

            // Transient carrier loading spinner ("USSD code running...", ProgressBar)
            if (extracted.isBlank() || isProgressSpinnerText(extracted) ||
                (hasSpinner && !hasInputField && !hasButtons)
            ) {
                if (isProgressSpinnerText(extracted) || hasSpinner) {
                    dialogEverSeen = true
                    lastDialogSeenAtMs = now
                    if (awaitingNewPopup) {
                        sawSpinnerSinceSubmit = true
                    }
                }
                return
            }

            // Genuine USSD/telephony dialog content visible
            dialogEverSeen = true
            lastDialogSeenAtMs = now

            // Auto-handle OEM Dual-SIM chooser popup if it interrupts dialing
            val wantedSlot = session.simSlot
            if (wantedSlot != null && wantedSlot >= 0 &&
                !simPickerHandled &&
                !hasInputField &&
                looksLikeSimChooser(extracted)
            ) {
                if (clickSimChoice(root, wantedSlot)) {
                    simPickerHandled = true
                    session.lastProgressAtMs.set(now)
                    stableCandidateNorm = ""
                    session.onStepProgress?.invoke("Selected SIM ${wantedSlot + 1} · waiting for menu...")
                    AppLogger.i(tag, "Selected SIM ${wantedSlot + 1} from chooser dialog", localOnly = true)
                    return
                }
            }

            // After submitting a step, wait until a genuinely NEW popup arrives (or spinner refreshed)
            if (awaitingNewPopup) {
                val sinceSubmit = now - submittedAtMs
                if (sinceSubmit < 280L) return
                val textChanged = norm != submittedPromptNorm
                val refreshedViaSpinner = sawSpinnerSinceSubmit &&
                    sinceSubmit >= session.settlingDelayMs.coerceAtLeast(450L)
                if (!textChanged && !refreshedViaSpinner) {
                    // Still displaying the previous step's dialog — keep waiting cleanly
                    return
                }
                // Wait for candidate text to finish rendering/stabilizing before accepting
                if (norm != stableCandidateNorm) {
                    stableCandidateNorm = norm
                    stableSinceMs = now
                    return
                }
                val settleNeeded = if (currentIdx < totalSteps) {
                    session.settlingDelayMs.coerceIn(180L, 1_000L)
                } else {
                    260L
                }
                if (now - stableSinceMs < settleNeeded) return
                // New popup confirmed!
                awaitingNewPopup = false
                sawSpinnerSinceSubmit = false
                session.lastProgressAtMs.set(now)
            } else {
                // Stabilize initial menu popup before reading/typing
                if (norm != stableCandidateNorm) {
                    stableCandidateNorm = norm
                    stableSinceMs = now
                    return
                }
                val initialSettle = if (currentIdx < totalSteps) {
                    session.settlingDelayMs.coerceIn(180L, 1_000L)
                } else {
                    260L
                }
                if (now - stableSinceMs < initialSettle) return
            }

            // Interactive steps remaining -> wait for EditText, type option, tap Send
            if (currentIdx < totalSteps) {
                if (!hasInputField) {
                    // Some OEMs briefly inflate text before EditText; allow a short grace before failing early
                    val waitForInputMs = if (lastDialogSeenAtMs > 0) now - stableSinceMs else 0L
                    if (waitForInputMs >= 700L && hasButtons) {
                        if (session.dismissAfterUssd) {
                            clickMatchingButton(root, dismissLabels, isPositive = false)
                        }
                        AccessibilityStateManager.completeSession(
                            session.executionId,
                            UssdExecutionResult.Failure(
                                "Menu ended before step ${currentIdx + 1}/$totalSteps: $extracted",
                                "failed"
                            )
                        )
                    }
                    return
                }

                if (processingStep.get()) return
                if (!processingStep.compareAndSet(false, true)) return

                val stepValue = session.steps[currentIdx]
                val isSensitive = currentIdx in session.sensitiveIndices
                val displayStep = if (isSensitive) "••••" else stepValue
                val promptSnapshotNorm = norm

                if (announcedMenuForStep != currentIdx) {
                    announcedMenuForStep = currentIdx
                    val preview = extracted.lineSequence().firstOrNull()?.take(48).orEmpty()
                    session.onStepProgress?.invoke(
                        "Step ${currentIdx + 1}/$totalSteps · menu \"$preview\" → sending $displayStep"
                    )
                }

                stepJob?.cancel()
                stepJob = serviceScope.launch {
                    try {
                        if (session.completion.isCompleted || session.isCancelled.get()) return@launch
                        if (AccessibilityStateManager.activeSession?.executionId != session.executionId) return@launch

                        val freshRoot = findBestDialogRoot(null)
                        if (freshRoot == null) {
                            handleInputRetry(session, "USSD popup disappeared before step ${currentIdx + 1}/$totalSteps")
                            return@launch
                        }
                        try {
                            val typed = setEditTextSmart(freshRoot, stepValue, isSensitive)
                            if (!typed) {
                                handleInputRetry(session, "Could not type input for step ${currentIdx + 1}/$totalSteps")
                                return@launch
                            }
                            delay(session.stepInputDelayMs.coerceIn(120L, 2_500L))
                            if (session.completion.isCompleted || session.isCancelled.get()) return@launch

                            val clicked = clickSendButton(freshRoot)
                            if (!clicked) {
                                handleInputRetry(session, "Could not tap Send for step ${currentIdx + 1}/$totalSteps")
                                return@launch
                            }

                            retryCountForStep = 0
                            submittedPromptNorm = promptSnapshotNorm
                            submittedAtMs = System.currentTimeMillis()
                            sawSpinnerSinceSubmit = false
                            awaitingNewPopup = true
                            stableCandidateNorm = ""
                            stableSinceMs = 0L
                            session.lastProgressAtMs.set(submittedAtMs)
                            val doneCount = session.stepIndex.incrementAndGet()
                            val nextLabel = if (doneCount < totalSteps) {
                                "Step $doneCount/$totalSteps sent · waiting for next menu..."
                            } else {
                                "Step $doneCount/$totalSteps sent · waiting for final response..."
                            }
                            AppLogger.i(tag, nextLabel, localOnly = true)
                            session.onStepProgress?.invoke(nextLabel)
                        } finally {
                            safeRecycle(freshRoot)
                        }
                    } finally {
                        processingStep.set(false)
                    }
                }
                return
            }

            // All steps submitted (or single-shot USSD): capture final response!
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
     * Multi-window telephony dialog search supporting overlaid USSD popups on
     * Samsung OneUI, Xiaomi MIUI/HyperOS, Oppo/Realme ColorOS, Vivo FunTouch, and Transsion/Tecno.
     */
    private fun findBestDialogRoot(event: AccessibilityEvent?): AccessibilityNodeInfo? {
        val active = rootInActiveWindow
        if (active != null) {
            val activePkg = active.packageName?.toString().orEmpty().lowercase()
            if (isTelephonyPackage(activePkg) && !isIgnoredLauncher(activePkg)) {
                return active
            }
        }

        val allWindows = runCatching { windows }.getOrNull().orEmpty()
        for (win in allWindows) {
            val winRoot = runCatching { win.root }.getOrNull() ?: continue
            val pkg = winRoot.packageName?.toString().orEmpty().lowercase()
            if (pkg == packageName.lowercase() || isIgnoredLauncher(pkg)) {
                safeRecycle(winRoot)
                continue
            }
            if (isTelephonyPackage(pkg) ||
                (pkg == "android" && (hasEditableField(winRoot) || hasAnyButton(winRoot) || hasProgressBar(winRoot)))
            ) {
                safeRecycle(active)
                return winRoot
            }
            safeRecycle(winRoot)
        }

        if (active != null) {
            val pkg = active.packageName?.toString().orEmpty().lowercase()
            if (pkg == "android" && (hasEditableField(active) || hasAnyButton(active) || hasProgressBar(active))) {
                return active
            }
            safeRecycle(active)
        }

        val src = event?.source ?: return null
        val srcPkg = src.packageName?.toString().orEmpty().lowercase()
        if (isTelephonyPackage(srcPkg) && !isIgnoredLauncher(srcPkg)) {
            return src
        }
        safeRecycle(src)
        return null
    }

    private fun handleInputRetry(session: ActiveUssdSession, reason: String) {
        retryCountForStep += 1
        stableCandidateNorm = ""
        AppLogger.w(tag, "$reason ($retryCountForStep/3)")
        if (retryCountForStep >= 3) {
            forceDismissUssdDialogAsync(returnHome = false)
            AccessibilityStateManager.completeSession(
                session.executionId,
                UssdExecutionResult.Failure(reason, "failed")
            )
        }
    }

    private fun isTelephonyPackage(pkg: String): Boolean {
        if (pkg.isBlank() || pkg == packageName.lowercase()) return false
        return pkg.contains("phone") ||
            pkg.contains("telecom") ||
            pkg.contains("dialer") ||
            pkg.contains("incallui") ||
            pkg.contains("stk") ||
            pkg.contains("telephony") ||
            pkg.contains("ussd")
    }

    private fun isIgnoredLauncher(pkg: String): Boolean {
        return pkg.contains("launcher") ||
            pkg.contains("miui.home") ||
            pkg.contains("trebuchet") ||
            pkg.contains("quickstep") ||
            pkg == "com.android.systemui"
    }

    private fun looksLikeTelephonyOrDialog(pkg: String, cls: String): Boolean {
        if (pkg == packageName.lowercase()) return false
        if (isTelephonyPackage(pkg) || pkg == "android") return true
        return cls.contains("dialog") || cls.contains("ussd") || cls.contains("alert")
    }

    private fun looksLikeSimChooser(text: String): Boolean {
        val lower = text.lowercase()
        val headerMatch = lower.contains("choose sim") ||
            lower.contains("select sim") ||
            lower.contains("call with") ||
            lower.contains("make call with") ||
            lower.contains("sim for this call") ||
            lower.contains("সিম নির্বাচন")
        val simMatch = lower.contains("sim 1") || lower.contains("sim1") ||
            lower.contains("sim 2") || lower.contains("sim2")
        return headerMatch && simMatch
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
                    while (cur != null && depth < 5) {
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
        val lower = text.trim().lowercase().replace("…", "...")
        return lower == "ussd code running..." ||
            lower == "ussd code running" ||
            lower == "mmi code started" ||
            lower == "mmi code started..." ||
            lower == "please wait..." ||
            lower == "please wait" ||
            lower == "sending..." ||
            lower == "sending" ||
            lower == "running..." ||
            lower == "loading..." ||
            lower == "dialing..." ||
            lower == "calling..." ||
            lower == "phone" ||
            lower == "অপেক্ষা করুন..." ||
            lower == "চলছে..."
    }

    private fun normalizeText(text: String): String {
        return text.trim()
            .replace(Regex("\\s+"), " ")
            .lowercase()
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
        } else if (cls.endsWith("TextView", ignoreCase = true) && !node.isEditable &&
            !cls.endsWith("EditText", ignoreCase = true)
        ) {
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

    private fun findEditableNode(node: AccessibilityNodeInfo, depth: Int = 0): AccessibilityNodeInfo? {
        if (depth > 12) return null
        val cls = node.className?.toString().orEmpty()
        if (node.isEditable || cls.endsWith("EditText", ignoreCase = true)) {
            return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                AccessibilityNodeInfo(node)
            } else {
                @Suppress("DEPRECATION")
                AccessibilityNodeInfo.obtain(node)
            }
        }
        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            try {
                val found = findEditableNode(child, depth + 1)
                if (found != null) return found
            } finally {
                safeRecycle(child)
            }
        }
        return null
    }

    /**
     * Enters text into the USSD EditText with verification and clipboard-paste fallback
     * for OEM ROMs that reject ACTION_SET_TEXT. Clears clipboard immediately when pasting.
     */
    private suspend fun setEditTextSmart(
        root: AccessibilityNodeInfo,
        value: String,
        isSensitive: Boolean
    ): Boolean {
        val field = findEditableNode(root) ?: return false
        try {
            val args = Bundle().apply {
                putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, value)
            }
            field.performAction(AccessibilityNodeInfo.ACTION_FOCUS)
            val set1 = field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
            if (set1) {
                delay(40L)
                if (fieldMatchesExactly(field, value)) return true
            }

            // Attempt 2: click input first, wait briefly, then SET_TEXT
            field.performAction(AccessibilityNodeInfo.ACTION_CLICK)
            delay(80L)
            field.performAction(AccessibilityNodeInfo.ACTION_FOCUS)
            val set2 = field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
            if (set2) {
                delay(40L)
                if (fieldMatchesExactly(field, value)) return true
            }

            // Attempt 3: clipboard paste fallback for picky OEM dialers (always scrubs clipboard)
            val cm = getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
            if (cm != null && !isSensitive) {
                val pasted = try {
                    val existingLen = field.text?.length ?: 0
                    if (existingLen > 0) {
                        val selArgs = Bundle().apply {
                            putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, 0)
                            putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, existingLen)
                        }
                        field.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, selArgs)
                    }
                    cm.setPrimaryClip(ClipData.newPlainText("ussd", value))
                    delay(50L)
                    field.performAction(AccessibilityNodeInfo.ACTION_PASTE)
                } finally {
                    runCatching {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                            cm.clearPrimaryClip()
                        } else {
                            cm.setPrimaryClip(ClipData.newPlainText("", ""))
                        }
                    }
                }
                if (pasted) return true
            }
            // If SET_TEXT returned true on a ROM that suppresses EditText text readback, accept it
            return set1 || set2
        } finally {
            safeRecycle(field)
        }
    }

    private fun fieldMatchesExactly(field: AccessibilityNodeInfo, expected: String): Boolean {
        runCatching { field.refresh() }
        val actual = field.text?.toString().orEmpty()
        val hint = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            field.hintText?.toString().orEmpty()
        } else {
            ""
        }
        if (actual == expected) return true
        // Masked password/PIN fields report bullets of matching length (e.g. "•••••")
        return actual.isNotEmpty() && actual != hint && actual.length == expected.length && field.isPassword
    }

    private fun isCarrierErrorText(text: String): Boolean {
        val lower = text.lowercase()
        return carrierErrorPatterns.any { lower.contains(it) }
    }

    private fun clickSendButton(root: AccessibilityNodeInfo): Boolean {
        if (clickMatchingButton(root, sendLabels, isPositive = true, excludeLabels = cancelOnlyLabels)) {
            return true
        }
        if (clickButtonById(root, isPositive = true, excludeLabels = cancelOnlyLabels)) {
            return true
        }
        return clickMatchingButton(root, sendFallbackLabels, isPositive = true, excludeLabels = cancelOnlyLabels)
    }

    private fun clickMatchingButton(
        root: AccessibilityNodeInfo,
        labels: List<String>,
        isPositive: Boolean,
        excludeLabels: List<String> = emptyList()
    ): Boolean {
        val excluded = excludeLabels.map { it.lowercase() }.toSet()
        for (label in labels) {
            val matches = root.findAccessibilityNodeInfosByText(label) ?: continue
            var clicked = false
            try {
                for (candidate in matches) {
                    if (clicked) break
                    val txt = candidate.text?.toString()?.trim()?.lowercase().orEmpty()
                    if (txt in excluded) continue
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
        return clickButtonRecursive(root, labels, isPositive, excluded, depth = 0)
    }

    private fun clickButtonById(
        node: AccessibilityNodeInfo,
        isPositive: Boolean,
        excludeLabels: List<String>,
        depth: Int = 0
    ): Boolean {
        if (depth > 12) return false
        val excluded = excludeLabels.map { it.lowercase() }.toSet()
        val cls = node.className?.toString().orEmpty()
        if ((cls.endsWith("Button", ignoreCase = true) || node.isClickable) && node.isEnabled) {
            val txt = node.text?.toString()?.trim()?.lowercase().orEmpty()
            val resId = node.viewIdResourceName.orEmpty().lowercase()
            if (txt !in excluded) {
                val idMatch = if (isPositive) {
                    resId.endsWith("button1") || resId.endsWith("send") || resId.endsWith("positive")
                } else {
                    resId.endsWith("button2") || resId.endsWith("button3") || resId.endsWith("cancel") || resId.endsWith("negative")
                }
                if (idMatch) return node.performAction(AccessibilityNodeInfo.ACTION_CLICK)
            }
        }
        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            try {
                if (clickButtonById(child, isPositive, excludeLabels, depth + 1)) return true
            } finally {
                safeRecycle(child)
            }
        }
        return false
    }

    private fun clickButtonRecursive(
        node: AccessibilityNodeInfo,
        labels: List<String>,
        isPositive: Boolean,
        excluded: Set<String>,
        depth: Int
    ): Boolean {
        if (depth > 12) return false
        val cls = node.className?.toString().orEmpty()
        if (cls.endsWith("Button", ignoreCase = true) && node.isClickable && node.isEnabled) {
            val txt = node.text?.toString()?.trim()?.lowercase().orEmpty()
            if (txt in excluded) return false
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
                if (clickButtonRecursive(child, labels, isPositive, excluded, depth + 1)) return true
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
