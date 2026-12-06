package com.iot.simmanager.accessibility

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.AccessibilityServiceInfo
import android.accessibilityservice.GestureDescription
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.Path
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.os.PersistableBundle
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import com.iot.simmanager.data.remote.models.UssdExecutionResult
import com.iot.simmanager.utils.AppLogger
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Smart Mode Multi-Step USSD Accessibility Engine (v2.4):
 * - Scores ALL interactive windows (`windows` + `rootInActiveWindow` + event window root) so
 *   overlay USSD dialogs are always picked over background Dialer keypad / launcher / IME windows
 *   across AOSP/Pixel, Samsung OneUI, Xiaomi MIUI/HyperOS, Oppo/Realme ColorOS, Vivo FunTouch,
 *   Motorola, and Transsion (Tecno/Infinix/Itel).
 * - Explicit step-by-step state machine:
 *   dial -> detect USSD popup -> fill EditText (focus + SET_TEXT, gesture-tap retry, clipboard
 *   paste fallback) -> re-fetch FRESH dialog root (so Send button enabled state updates!) ->
 *   click Send (text/desc/resId/2-button heuristic + ancestor click + gesture-tap + IME_ENTER) ->
 *   wait for NEW popup (text change / spinner / window change / cleared input) -> repeat ->
 *   capture final response & dismiss.
 * - Lightweight 200ms active watcher runs ONLY during an active USSD session.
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
    @Volatile private var submittedStepValue: String = ""
    @Volatile private var submittedAtMs: Long = 0L
    @Volatile private var sawSpinnerSinceSubmit: Boolean = false
    @Volatile private var sawWindowChangeSinceSubmit: Boolean = false
    @Volatile private var dialogEverSeen: Boolean = false
    @Volatile private var lastDialogSeenAtMs: Long = 0L
    @Volatile private var stableCandidateNorm: String = ""
    @Volatile private var stableSinceMs: Long = 0L
    @Volatile private var retryCountForStep: Int = 0
    @Volatile private var simPickerHandled: Boolean = false
    @Volatile private var announcedMenuForStep: Int = -1
    @Volatile private var lastEventEvalMs: Long = 0L
    @Volatile private var lastWinDiagLogMs: Long = 0L
    @Volatile private var lastLoggedDialogKey: String = ""

    private val sendLabels = listOf(
        "send", "reply", "submit", "next", "confirm", "yes",
        "পাঠান", "উত্তর", "নিশ্চিত", "হ্যাঁ",
        "भेजें", "उत्तर", "إرسال", "envoyer", "enviar", "kirim"
    )
    private val sendFallbackLabels = listOf("ok", "okay", "done", "ঠিক আছে")
    private val cancelOnlyLabels = listOf(
        "cancel", "close", "dismiss", "abort", "no", "back",
        "বাতিল", "বন্ধ", "না", "रद्द करें", "إلغاء", "annuler", "cancelar", "batal"
    )
    private val dismissLabels = listOf(
        "cancel", "close", "dismiss", "done", "ok", "okay",
        "বাতিল", "বন্ধ", "ঠিক আছে"
    )
    private val positiveResIdHints = listOf(
        "button1", "btn_send", "ussd_send", "send_button", "send_btn", "send",
        "positive", "md_buttondefaultpositive", "btn_positive", "submit", "reply", "confirm"
    )
    private val negativeResIdHints = listOf(
        "button2", "button3", "btn_cancel", "cancel_button", "cancel_btn", "cancel",
        "negative", "md_buttondefaultnegative", "btn_negative", "dismiss", "close"
    )
    private val inputResIdHints = listOf(
        "input_field", "ussd_input", "dialog_input", "et_input", "edit_input", "mmi_input",
        "android:id/input", ":id/input", ":id/edit", "edittext"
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
        // Re-assert required flags at runtime so OEM ROMs that cache XML config across updates
        // still expose interactive overlay windows and view resource IDs.
        runCatching {
            val info = serviceInfo ?: AccessibilityServiceInfo()
            info.eventTypes = info.eventTypes or
                AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED or
                AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED or
                AccessibilityEvent.TYPE_WINDOWS_CHANGED
            info.flags = info.flags or
                AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS or
                AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS or
                AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
            info.notificationTimeout = 50L
            serviceInfo = info
        }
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
            AppLogger.i(
                tag,
                "Watcher started for ${session.ussdCode} (${session.steps.size} step(s))",
                localOnly = true
            )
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
                        .onFailure { e ->
                            AppLogger.w(tag, "Watcher error: ${e.message}", localOnly = true)
                        }
                    delay(200L)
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
        submittedStepValue = ""
        submittedAtMs = 0L
        sawSpinnerSinceSubmit = false
        sawWindowChangeSinceSubmit = false
        dialogEverSeen = false
        lastDialogSeenAtMs = 0L
        stableCandidateNorm = ""
        stableSinceMs = 0L
        retryCountForStep = 0
        simPickerHandled = false
        announcedMenuForStep = -1
        lastEventEvalMs = 0L
        lastWinDiagLogMs = 0L
        lastLoggedDialogKey = ""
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

    /** Dispatches a single physical tap at screen coordinates (fallback when ACTION_CLICK fails). */
    private suspend fun performTapGesture(rect: Rect): Boolean {
        if (rect.isEmpty || rect.width() <= 0 || rect.height() <= 0) return false
        val cx = rect.centerX().toFloat().coerceAtLeast(1f)
        val cy = rect.centerY().toFloat().coerceAtLeast(1f)
        val done = CompletableDeferred<Boolean>()
        val dispatched = runCatching {
            val path = Path().apply { moveTo(cx, cy) }
            val gesture = GestureDescription.Builder()
                .addStroke(GestureDescription.StrokeDescription(path, 0L, 60L))
                .build()
            dispatchGesture(
                gesture,
                object : GestureResultCallback() {
                    override fun onCompleted(gestureDescription: GestureDescription?) {
                        done.complete(true)
                    }
                    override fun onCancelled(gestureDescription: GestureDescription?) {
                        done.complete(false)
                    }
                },
                null
            )
        }.getOrDefault(false)
        if (!dispatched) return false
        return withTimeoutOrNull(500L) { done.await() } ?: true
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
        val candidate = findBestDialogRoot(null, allowLog = false) ?: return false
        return try {
            clickMatchingButton(candidate, dismissLabels, isPositive = false) != null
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
                    val stillOpen = findBestDialogRoot(null, allowLog = false)
                    val hasDialog = stillOpen != null
                    safeRecycle(stillOpen)
                    if (hasDialog) {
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
            type != AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED &&
            type != AccessibilityEvent.TYPE_WINDOWS_CHANGED
        ) {
            return
        }

        val now = System.currentTimeMillis()
        if (type == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED &&
            awaitingNewPopup &&
            now - submittedAtMs >= 160L
        ) {
            val evPkg = event.packageName?.toString().orEmpty().lowercase()
            if (!isImePackage(evPkg) && evPkg != packageName.lowercase()) {
                sawWindowChangeSinceSubmit = true
            }
        }

        // Light throttle during rapid content updates (window state changes always run right away)
        if (type == AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED && now - lastEventEvalMs < 90L) {
            return
        }
        lastEventEvalMs = now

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
        val stepLabel = when {
            totalSteps == 0 -> session.ussdCode
            currentIdx < totalSteps -> "step ${currentIdx + 1}/$totalSteps"
            else -> "final response"
        }

        // Per-step stall timeout (auto-fails dead menus promptly instead of hanging forever)
        if (session.dialDispatched.get() &&
            !processingStep.get() &&
            now - session.lastProgressAtMs.get() >= session.perStepTimeoutMs
        ) {
            AppLogger.w(tag, "Smart Mode stall timeout waiting for $stepLabel (${session.perStepTimeoutMs / 1000}s)")
            logVisibleWindowsSummary(force = true)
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

        if (!session.dialDispatched.get() && now - session.startedAtMs < 2_500L) return
        if (now - session.startedAtMs < 200L) return
        if (processingStep.get()) return

        val root = findBestDialogRoot(event, allowLog = true)
        if (root == null) {
            // Detect if a live USSD popup disappeared mid-session without completing
            if (dialogEverSeen) {
                val goneMs = now - lastDialogSeenAtMs
                val vanishLimit = if (currentIdx >= totalSteps && awaitingNewPopup) 6_500L else 5_000L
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
            val pkg = root.packageName?.toString().orEmpty()
            val extracted = extractDialogText(root)
            val norm = normalizeText(extracted)
            val hasInputField = hasEditableField(root)
            val hasButtons = hasAnyClickableAction(root)
            val hasSpinner = hasProgressBar(root)

            val diagKey = "$pkg|$hasInputField|$hasButtons|${norm.take(40)}"
            if (diagKey != lastLoggedDialogKey) {
                lastLoggedDialogKey = diagKey
                AppLogger.i(
                    tag,
                    "Dialog [$pkg] edit=$hasInputField btn=$hasButtons spin=$hasSpinner txt=\"${extracted.replace('\n', ' ').take(70)}\"",
                    localOnly = true
                )
            }

            // If there is NO input field, treat blank / spinner text as loading ("USSD code running...")
            // IMPORTANT: If an EditText IS already present and we have steps to send, never block on a spinner!
            if (!hasInputField && (extracted.isBlank() || isProgressSpinnerText(extracted) || hasSpinner)) {
                if (isProgressSpinnerText(extracted) || hasSpinner) {
                    dialogEverSeen = true
                    lastDialogSeenAtMs = now
                    if (awaitingNewPopup) {
                        sawSpinnerSinceSubmit = true
                    }
                }
                return
            }

            // Also ignore an empty window with neither input nor text
            if (extracted.isBlank() && !hasInputField) return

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

            // Use a composite token when extracted text is empty but an EditText exists
            val effectiveNorm = norm.ifEmpty { if (hasInputField) "__input_only_step_${currentIdx}__" else "" }

            // After submitting a step, wait until a genuinely NEW popup arrives
            if (awaitingNewPopup) {
                val sinceSubmit = now - submittedAtMs
                if (sinceSubmit < 250L) return

                val textChanged = norm.isNotEmpty() && norm != submittedPromptNorm
                val refreshedViaSpinner = sawSpinnerSinceSubmit && sinceSubmit >= 350L
                val refreshedViaWindow = sawWindowChangeSinceSubmit && sinceSubmit >= 400L
                val inputCleared = hasInputField &&
                    submittedStepValue.isNotEmpty() &&
                    sinceSubmit >= 950L &&
                    readEditableText(root).isEmpty()

                if (!textChanged && !refreshedViaSpinner && !refreshedViaWindow && !inputCleared) {
                    // Still displaying the previous step's dialog — keep waiting cleanly
                    return
                }

                // Brief stabilization so menu text finishes inflating
                if (effectiveNorm != stableCandidateNorm) {
                    stableCandidateNorm = effectiveNorm
                    stableSinceMs = now
                    return
                }
                val settleNeeded = if (currentIdx < totalSteps && hasInputField) {
                    session.settlingDelayMs.coerceIn(150L, 450L)
                } else {
                    240L
                }
                if (now - stableSinceMs < settleNeeded) return

                // New popup confirmed!
                awaitingNewPopup = false
                sawSpinnerSinceSubmit = false
                sawWindowChangeSinceSubmit = false
                session.lastProgressAtMs.set(now)
            } else {
                // Stabilize initial menu popup before reading/typing
                if (effectiveNorm != stableCandidateNorm) {
                    stableCandidateNorm = effectiveNorm
                    stableSinceMs = now
                    return
                }
                val initialSettle = if (currentIdx < totalSteps && hasInputField) {
                    session.settlingDelayMs.coerceIn(150L, 450L)
                } else {
                    240L
                }
                if (now - stableSinceMs < initialSettle) return
            }

            // Interactive steps remaining -> fill EditText with step value, then tap Send!
            if (currentIdx < totalSteps) {
                if (!hasInputField) {
                    // Fail immediately on explicit carrier error; otherwise give slow OEMs 1.2s to attach EditText
                    val isErr = isCarrierErrorText(extracted)
                    val waitForInputMs = now - stableSinceMs
                    if ((isErr || waitForInputMs >= 1_200L) && hasButtons && !hasSpinner) {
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

                if (!processingStep.compareAndSet(false, true)) return

                val stepValue = session.steps[currentIdx]
                val isSensitive = currentIdx in session.sensitiveIndices
                val displayStep = if (isSensitive) "••••" else stepValue
                val promptSnapshotNorm = norm

                if (announcedMenuForStep != currentIdx) {
                    announcedMenuForStep = currentIdx
                    val preview = extracted.lineSequence().firstOrNull()?.take(48).orEmpty()
                    val msg = if (preview.isNotEmpty()) {
                        "Step ${currentIdx + 1}/$totalSteps · \"$preview\" → typing $displayStep"
                    } else {
                        "Step ${currentIdx + 1}/$totalSteps · typing $displayStep"
                    }
                    session.onStepProgress?.invoke(msg)
                }

                stepJob?.cancel()
                stepJob = serviceScope.launch {
                    try {
                        if (session.completion.isCompleted || session.isCancelled.get()) return@launch
                        if (AccessibilityStateManager.activeSession?.executionId != session.executionId) return@launch

                        // 1. Fill the USSD input box (fetches fresh EditText internally on retry)
                        val typeMethod = setEditTextSmart(stepValue, isSensitive)
                        if (typeMethod == null) {
                            handleInputRetry(session, "Could not fill USSD input for step ${currentIdx + 1}/$totalSteps")
                            return@launch
                        }
                        AppLogger.i(
                            tag,
                            "Step ${currentIdx + 1}/$totalSteps typed \"$displayStep\" via $typeMethod",
                            localOnly = true
                        )

                        // Wait briefly so the dialog's TextWatcher enables the Send button
                        delay(session.stepInputDelayMs.coerceIn(150L, 2_500L))
                        if (session.completion.isCompleted || session.isCancelled.get()) return@launch

                        // 2. Re-fetch a BRAND-NEW dialog root & tap Send (avoids stale disabled button snapshots!)
                        val sendMethod = clickSendButtonWithRetries()
                        if (sendMethod == null) {
                            handleInputRetry(session, "Typed \"$displayStep\" but could not click Send on step ${currentIdx + 1}/$totalSteps")
                            return@launch
                        }

                        retryCountForStep = 0
                        submittedPromptNorm = promptSnapshotNorm
                        submittedStepValue = stepValue
                        submittedAtMs = System.currentTimeMillis()
                        sawSpinnerSinceSubmit = false
                        sawWindowChangeSinceSubmit = false
                        awaitingNewPopup = true
                        stableCandidateNorm = ""
                        stableSinceMs = 0L
                        lastLoggedDialogKey = ""
                        session.lastProgressAtMs.set(submittedAtMs)

                        val doneCount = session.stepIndex.incrementAndGet()
                        val nextLabel = if (doneCount < totalSteps) {
                            "Step $doneCount/$totalSteps sent ($displayStep) · waiting for next popup..."
                        } else {
                            "Step $doneCount/$totalSteps sent ($displayStep) · waiting for final response..."
                        }
                        AppLogger.i(tag, "$nextLabel [click=$sendMethod]", localOnly = true)
                        session.onStepProgress?.invoke(nextLabel)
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

    // -------------------------------------------------------------------------
    // Multi-window USSD dialog discovery (scores EVERY interactive window!)
    // -------------------------------------------------------------------------

    private data class WindowCandidate(
        val root: AccessibilityNodeInfo,
        val score: Int,
        val pkg: String
    )

    private fun findBestDialogRoot(event: AccessibilityEvent?, allowLog: Boolean): AccessibilityNodeInfo? {
        val selfPkg = packageName.lowercase()
        val seenWindowIds = HashSet<Int>()
        val candidates = ArrayList<WindowCandidate>()

        fun consider(
            node: AccessibilityNodeInfo?,
            winType: Int = -1,
            layer: Int = 0,
            isActive: Boolean = false,
            isFocused: Boolean = false
        ) {
            if (node == null) return
            val pkg = node.packageName?.toString().orEmpty().lowercase()
            if (pkg.isBlank() || pkg == selfPkg || isImePackage(pkg)) {
                safeRecycle(node)
                return
            }
            val wid = node.windowId
            if (wid >= 0 && !seenWindowIds.add(wid)) {
                safeRecycle(node)
                return
            }
            val score = scoreWindowAsUssdDialog(node, pkg, winType, layer, isActive, isFocused)
            if (score >= 50) {
                candidates.add(WindowCandidate(node, score, pkg))
            } else {
                safeRecycle(node)
            }
        }

        // 1. Inspect ALL interactive windows (catches system/overlay USSD dialogs above dialer/launcher/IME!)
        val allWindows = runCatching { windows }.getOrNull().orEmpty()
        for (win in allWindows) {
            val wType = win.type
            if (wType == AccessibilityWindowInfo.TYPE_INPUT_METHOD ||
                wType == AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY
            ) {
                continue
            }
            val winRoot = runCatching { win.root }.getOrNull() ?: continue
            consider(
                node = winRoot,
                winType = wType,
                layer = win.layer,
                isActive = win.isActive,
                isFocused = win.isFocused
            )
        }

        // 2. Also inspect rootInActiveWindow (in case a ROM omits it from windows)
        consider(node = runCatching { rootInActiveWindow }.getOrNull(), isActive = true, isFocused = true)

        // 3. Also inspect the event source's TRUE top-level window root (never a bare child TextView)
        val rawSrc = event?.source
        if (rawSrc != null) {
            val srcRoot = walkToWindowRoot(rawSrc)
            consider(node = srcRoot)
        }

        if (candidates.isEmpty()) {
            if (allowLog) logVisibleWindowsSummary(force = false)
            return null
        }

        // Pick highest-scoring window and recycle all other candidates
        candidates.sortByDescending { it.score }
        val winner = candidates[0]
        for (i in 1 until candidates.size) {
            safeRecycle(candidates[i].root)
        }
        return winner.root
    }

    private fun scoreWindowAsUssdDialog(
        root: AccessibilityNodeInfo,
        pkg: String,
        winType: Int,
        layer: Int,
        isActive: Boolean,
        isFocused: Boolean
    ): Int {
        val isLauncher = isIgnoredLauncher(pkg)
        val isSystemUi = pkg == "com.android.systemui"
        val isTel = isTelephonyPackage(pkg)
        val isAndroidSys = pkg == "android"

        val hasEdit = hasEditableField(root)
        val hasSend = hasButtonMatching(root, sendLabels, positiveResIdHints)
        val hasCancel = hasButtonMatching(root, cancelOnlyLabels, negativeResIdHints)
        val hasOk = hasButtonMatching(root, sendFallbackLabels, emptyList())
        val hasAnyAction = hasSend || hasCancel || hasOk || hasAnyButton(root)
        val hasSpinner = hasProgressBar(root)
        val hasDialogIds = hasUssdDialogResourceIds(root)

        // Skip status bar / nav bar / lockscreen / launcher UNLESS it genuinely hosts an input dialog with Send+Cancel
        if (isLauncher) {
            return if (hasEdit && hasSend && hasCancel) 110 else -100
        }
        if (isSystemUi) {
            return if (hasEdit && (hasSend || hasCancel)) 120 else -100
        }

        // Never mistake the phone Dialer's 0-9 keypad behind the popup for a USSD dialog!
        if (!hasSend && !hasCancel && looksLikeDialerKeypad(root)) {
            return -200
        }

        var score = 0

        // Highest priority: ANY non-launcher, non-IME popup containing an EditText + Send/Cancel/OK buttons!
        if (hasEdit && hasSend) score += 180
        else if (hasEdit && (hasCancel || hasOk)) score += 150
        else if (hasEdit && hasAnyAction && (isTel || isAndroidSys || hasDialogIds)) score += 130
        else if (hasEdit && (isTel || isAndroidSys)) score += 105

        // Strong positive signal for telephony / Android system AlertDialog without EditText (final response / error / SIM picker / spinner)
        if (isTel) score += 60
        else if (isAndroidSys && (hasEdit || hasAnyAction || hasSpinner || hasDialogIds)) score += 55
        else if (hasDialogIds && (hasSend || hasCancel || hasOk)) score += 50

        if (hasSend && hasCancel) score += 40
        else if (hasCancel && hasSpinner) score += 30
        else if (hasOk && (isTel || isAndroidSys)) score += 25

        if (hasDialogIds) score += 30
        if (hasSpinner && (isTel || isAndroidSys)) score += 20

        // Prefer overlay / top-most active dialog window
        if (winType == AccessibilityWindowInfo.TYPE_SYSTEM) score += 20
        if (isFocused) score += 10
        if (isActive) score += 8
        score += (layer.coerceIn(0, 30) / 3)

        // Avoid selecting an empty telephony background window when it has no input, buttons, spinner, or text
        if (!hasEdit && !hasAnyAction && !hasSpinner && !hasDialogIds) {
            val txt = extractDialogText(root)
            if (txt.isBlank()) return 0
        }

        return score
    }

    private fun walkToWindowRoot(start: AccessibilityNodeInfo): AccessibilityNodeInfo {
        var cur = start
        var steps = 0
        while (steps < 25) {
            val p = cur.parent ?: break
            if (cur !== start) safeRecycle(cur)
            else safeRecycle(start)
            cur = p
            steps++
        }
        return cur
    }

    private fun logVisibleWindowsSummary(force: Boolean) {
        val now = System.currentTimeMillis()
        if (!force && now - lastWinDiagLogMs < 2_500L) return
        lastWinDiagLogMs = now
        val summary = runCatching {
            val parts = ArrayList<String>()
            for (win in windows.orEmpty()) {
                val r = runCatching { win.root }.getOrNull() ?: continue
                try {
                    val pkg = r.packageName?.toString().orEmpty()
                    if (pkg.isBlank() || win.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD) continue
                    val e = if (hasEditableField(r)) "E" else "-"
                    val b = if (hasAnyClickableAction(r)) "B" else "-"
                    val s = if (hasProgressBar(r)) "S" else "-"
                    parts.add("$pkg(t${win.type}/$e$b$s)")
                } finally {
                    safeRecycle(r)
                }
            }
            if (parts.isEmpty()) {
                val a = rootInActiveWindow
                if (a != null) {
                    val pkg = a.packageName?.toString().orEmpty()
                    safeRecycle(a)
                    "active=$pkg"
                } else {
                    "none"
                }
            } else {
                parts.take(6).joinToString(", ")
            }
        }.getOrDefault("err")
        AppLogger.i(tag, "Waiting for USSD popup · windows: [$summary]", localOnly = true)
    }

    private fun handleInputRetry(session: ActiveUssdSession, reason: String) {
        retryCountForStep += 1
        stableCandidateNorm = ""
        AppLogger.w(tag, "$reason (attempt $retryCountForStep/4)")
        if (retryCountForStep >= 4) {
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
            pkg.contains("ussd") ||
            pkg.contains("mmi") ||
            pkg.contains("simactivate") ||
            pkg.contains("simsettings") ||
            pkg.contains("contacts") ||
            pkg.contains("mediatek") ||
            pkg.contains("qti") ||
            pkg.contains("callui")
    }

    private fun isImePackage(pkg: String): Boolean {
        return pkg.contains("inputmethod") ||
            pkg.contains("gboard") ||
            pkg.contains("swiftkey") ||
            pkg.contains("honeyboard") ||
            pkg.contains("keyboard") ||
            pkg.contains("ridmik") ||
            pkg.endsWith(".ime") ||
            pkg.contains(".ime.")
    }

    private fun isIgnoredLauncher(pkg: String): Boolean {
        return pkg.contains("launcher") ||
            pkg.contains("miui.home") ||
            pkg.contains("trebuchet") ||
            pkg.contains("quickstep") ||
            pkg.contains("hios.home") ||
            pkg.contains("xos.home")
    }

    private fun looksLikeDialerKeypad(root: AccessibilityNodeInfo): Boolean {
        var digitHits = 0
        for (d in listOf("dialpad", "one", "two", "three", "star", "pound")) {
            val found = findNodeByResIdSubstring(root, d, maxDepth = 8)
            if (found != null) {
                safeRecycle(found)
                digitHits++
                if (digitHits >= 3) return true
            }
        }
        return false
    }

    private fun hasUssdDialogResourceIds(node: AccessibilityNodeInfo, depth: Int = 0): Boolean {
        if (depth > 14) return false
        val id = node.viewIdResourceName.orEmpty().lowercase()
        if (id.isNotEmpty() && (
                id.contains("input_field") ||
                id.contains("ussd") ||
                id.contains("mmi") ||
                id == "android:id/button1" ||
                id == "android:id/message" ||
                id.endsWith(":id/alerttitle") ||
                id.endsWith(":id/buttonpanel")
            )
        ) {
            return true
        }
        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            try {
                if (hasUssdDialogResourceIds(child, depth + 1)) return true
            } finally {
                safeRecycle(child)
            }
        }
        return false
    }

    private fun findNodeByResIdSubstring(
        node: AccessibilityNodeInfo,
        needle: String,
        depth: Int = 0,
        maxDepth: Int = 10
    ): AccessibilityNodeInfo? {
        if (depth > maxDepth) return null
        val id = node.viewIdResourceName.orEmpty().lowercase()
        if (id.endsWith(":id/$needle") || id.contains("dialpad_$needle")) {
            return copyNode(node)
        }
        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            try {
                val res = findNodeByResIdSubstring(child, needle, depth + 1, maxDepth)
                if (res != null) return res
            } finally {
                safeRecycle(child)
            }
        }
        return null
    }

    private fun looksLikeSimChooser(text: String): Boolean {
        val lower = text.lowercase()
        val headerMatch = lower.contains("choose sim") ||
            lower.contains("select sim") ||
            lower.contains("call with") ||
            lower.contains("make call with") ||
            lower.contains("sim for this call") ||
            lower.contains("ask every time") ||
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
                    val clickable = findClickableAncestor(m, maxHops = 5)
                    if (clickable != null) {
                        try {
                            clicked = clickable.performAction(AccessibilityNodeInfo.ACTION_CLICK)
                        } finally {
                            safeRecycle(clickable)
                        }
                    }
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
            lower == "running ussd code..." ||
            lower == "running ussd code" ||
            lower == "ussd running..." ||
            lower == "mmi code started" ||
            lower == "mmi code started..." ||
            lower == "mmi code running..." ||
            lower == "please wait..." ||
            lower == "please wait" ||
            lower == "wait..." ||
            lower == "processing..." ||
            lower == "processing request..." ||
            lower == "requesting..." ||
            lower == "connecting..." ||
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
        if (depth > 12) return false
        val cls = node.className?.toString().orEmpty()
        if (cls.contains("ProgressBar", ignoreCase = true) && node.isVisibleToUser) return true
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
        if (depth > 14) return false
        val cls = node.className?.toString().orEmpty()
        if (cls.endsWith("Button", ignoreCase = true) && node.isClickable) return true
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

    private fun hasAnyClickableAction(root: AccessibilityNodeInfo): Boolean {
        return hasAnyButton(root) ||
            hasButtonMatching(root, sendLabels, positiveResIdHints) ||
            hasButtonMatching(root, cancelOnlyLabels, negativeResIdHints) ||
            hasButtonMatching(root, sendFallbackLabels, emptyList())
    }

    private fun hasButtonMatching(
        node: AccessibilityNodeInfo,
        labels: List<String>,
        resIdHints: List<String>,
        depth: Int = 0
    ): Boolean {
        if (depth > 14) return false
        if (!isEditableNode(node)) {
            val txt = node.text?.toString()?.trim()?.lowercase().orEmpty()
            val desc = node.contentDescription?.toString()?.trim()?.lowercase().orEmpty()
            val resId = node.viewIdResourceName.orEmpty().lowercase()
            val idHit = resId.isNotEmpty() && resIdHints.any { matchesResIdHint(resId, it) }
            val labelHit = (txt.isNotEmpty() && labels.any { txt == it }) ||
                (desc.isNotEmpty() && labels.any { desc == it })
            if (idHit || labelHit) {
                val cls = node.className?.toString().orEmpty()
                if (cls.endsWith("Button", ignoreCase = true) || node.isClickable || hasClickableParent(node, 3)) {
                    return true
                }
            }
        }
        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            try {
                if (hasButtonMatching(child, labels, resIdHints, depth + 1)) return true
            } finally {
                safeRecycle(child)
            }
        }
        return false
    }

    private fun hasClickableParent(node: AccessibilityNodeInfo, maxHops: Int): Boolean {
        val found = findClickableAncestor(node, maxHops) ?: return false
        safeRecycle(found)
        return true
    }

    private fun extractDialogText(root: AccessibilityNodeInfo): String {
        val parts = mutableListOf<String>()
        val descFallback = mutableListOf<String>()
        val buttonTexts = mutableSetOf<String>()
        collectTexts(root, parts, descFallback, buttonTexts, depth = 0)
        val filtered = parts
            .map { it.trim() }
            .filter {
                it.isNotEmpty() &&
                    it.lowercase() !in buttonTexts &&
                    it.lowercase() !in sendLabels &&
                    it.lowercase() !in cancelOnlyLabels &&
                    it.lowercase() !in sendFallbackLabels
            }
            .distinct()
        val result = if (filtered.isNotEmpty()) {
            filtered.joinToString("\n").trim()
        } else {
            descFallback
                .map { it.trim() }
                .filter { it.isNotEmpty() && it.lowercase() !in buttonTexts }
                .distinct()
                .joinToString("\n")
                .trim()
        }
        return result
    }

    private fun collectTexts(
        node: AccessibilityNodeInfo,
        parts: MutableList<String>,
        descFallback: MutableList<String>,
        buttonTexts: MutableSet<String>,
        depth: Int
    ) {
        if (depth > 16) return
        val cls = node.className?.toString().orEmpty()
        val txt = node.text?.toString()?.trim().orEmpty()
        val desc = node.contentDescription?.toString()?.trim().orEmpty()
        val isBtn = cls.endsWith("Button", ignoreCase = true)
        val isEdit = isEditableNode(node)

        if (isBtn) {
            if (txt.isNotEmpty()) buttonTexts.add(txt.lowercase())
            if (desc.isNotEmpty()) buttonTexts.add(desc.lowercase())
        } else if (!isEdit) {
            if (txt.isNotEmpty()) {
                // Skip standalone clickable Send/Cancel/OK TextViews
                val lower = txt.lowercase()
                val looksLikeActionLabel = (node.isClickable || hasClickableParent(node, 1)) &&
                    (lower in sendLabels || lower in cancelOnlyLabels || lower in sendFallbackLabels)
                if (looksLikeActionLabel) {
                    buttonTexts.add(lower)
                } else {
                    parts.add(txt)
                }
            } else if (desc.isNotEmpty() && desc.length > 3 && !node.isClickable) {
                descFallback.add(desc)
            }
        }
        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            try {
                collectTexts(child, parts, descFallback, buttonTexts, depth + 1)
            } finally {
                safeRecycle(child)
            }
        }
    }

    // -------------------------------------------------------------------------
    // Input box (EditText) detection & rock-solid typing
    // -------------------------------------------------------------------------

    private fun isEditableNode(node: AccessibilityNodeInfo): Boolean {
        if (node.isEditable) return true
        val cls = node.className?.toString().orEmpty()
        if (cls.contains("EditText", ignoreCase = true)) return true
        val resId = node.viewIdResourceName.orEmpty().lowercase()
        if (resId.isNotEmpty() && inputResIdHints.any { resId.contains(it) }) return true
        val supportsSetText = node.actionList?.any {
            it.id == AccessibilityNodeInfo.ACTION_SET_TEXT
        } == true
        return supportsSetText && !cls.endsWith("Button", ignoreCase = true)
    }

    private fun hasEditableField(node: AccessibilityNodeInfo, depth: Int = 0): Boolean {
        if (depth > 16) return false
        if (isEditableNode(node)) return true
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

    private fun readEditableText(root: AccessibilityNodeInfo): String {
        val field = findEditableNode(root) ?: return ""
        return try {
            runCatching { field.refresh() }
            val txt = field.text?.toString().orEmpty()
            val hint = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                field.hintText?.toString().orEmpty()
            } else {
                ""
            }
            if (txt == hint) "" else txt
        } finally {
            safeRecycle(field)
        }
    }

    private fun findEditableNode(root: AccessibilityNodeInfo): AccessibilityNodeInfo? {
        var best: AccessibilityNodeInfo? = null
        var bestScore = Int.MIN_VALUE

        fun visit(node: AccessibilityNodeInfo, depth: Int) {
            if (depth > 16) return
            if (isEditableNode(node)) {
                var sc = 0
                val resId = node.viewIdResourceName.orEmpty().lowercase()
                val cls = node.className?.toString().orEmpty()
                if (resId.contains("input_field") || resId.contains("ussd_input")) sc += 100
                else if (inputResIdHints.any { resId.contains(it) }) sc += 60
                if (node.isEditable) sc += 40
                if (cls.contains("EditText", ignoreCase = true)) sc += 30
                if (node.isVisibleToUser) sc += 25
                if (node.isEnabled) sc += 20
                if (node.isFocused) sc += 10
                val rect = Rect()
                node.getBoundsInScreen(rect)
                if (!rect.isEmpty) sc += 10
                if (sc > bestScore) {
                    safeRecycle(best)
                    best = copyNode(node)
                    bestScore = sc
                }
            }
            for (i in 0 until node.childCount) {
                val child = node.getChild(i) ?: continue
                try {
                    visit(child, depth + 1)
                } finally {
                    safeRecycle(child)
                }
            }
        }

        visit(root, 0)
        return best
    }

    /**
     * Fills the USSD EditText with `value` using layered fallbacks:
     * 1. ACTION_FOCUS + ACTION_SET_TEXT (fresh dialog root)
     * 2. ACTION_CLICK (or physical gesture tap on bounds) to activate input focus -> re-fetch fresh EditText -> ACTION_SET_TEXT
     * 3. Clipboard paste fallback (select all + paste + immediate clipboard clear) for non-sensitive values
     * Returns the method name on success, or null on failure.
     */
    private suspend fun setEditTextSmart(value: String, isSensitive: Boolean): String? {
        val args = Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, value)
        }

        var setReturnedTrue = false
        val fieldBounds = Rect()

        // Attempt 1: Focus + ACTION_SET_TEXT directly on fresh dialog root
        val root1 = findBestDialogRoot(null, allowLog = false) ?: return null
        try {
            val field1 = findEditableNode(root1) ?: return null
            try {
                field1.getBoundsInScreen(fieldBounds)
                field1.performAction(AccessibilityNodeInfo.ACTION_FOCUS)
                val ok1 = field1.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
                if (ok1) {
                    setReturnedTrue = true
                    delay(60L)
                    if (fieldMatchesExactly(field1, value)) return "SET_TEXT"
                }
                // Try clicking inside the field before Attempt 2
                val clickedField = field1.performAction(AccessibilityNodeInfo.ACTION_CLICK)
                if (!clickedField && !fieldBounds.isEmpty) {
                    performTapGesture(fieldBounds)
                }
            } finally {
                safeRecycle(field1)
            }
        } finally {
            safeRecycle(root1)
        }

        // Wait for input focus & soft-keyboard attachment
        delay(140L)

        // Attempt 2: Re-fetch fresh EditText after click/tap focus, then ACTION_SET_TEXT
        val root2 = findBestDialogRoot(null, allowLog = false) ?: return if (setReturnedTrue) "SET_TEXT(blind)" else null
        try {
            val field2 = findEditableNode(root2) ?: return if (setReturnedTrue) "SET_TEXT(blind)" else null
            try {
                // Check if Attempt 1 already landed asynchronously
                if (fieldMatchesExactly(field2, value)) return "SET_TEXT(async)"

                field2.performAction(AccessibilityNodeInfo.ACTION_FOCUS)
                val ok2 = field2.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
                if (ok2) {
                    setReturnedTrue = true
                    delay(70L)
                    if (fieldMatchesExactly(field2, value)) return "CLICK+SET_TEXT"
                }

                // Attempt 2b: Real coordinate tap onto input box, then SET_TEXT (some MIUI/ColorOS overlays require touch focus)
                val rect2 = Rect()
                field2.getBoundsInScreen(rect2)
                if (!rect2.isEmpty && !field2.isFocused) {
                    performTapGesture(rect2)
                    delay(120L)
                    runCatching { field2.refresh() }
                    field2.performAction(AccessibilityNodeInfo.ACTION_FOCUS)
                    val ok2b = field2.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
                    if (ok2b) {
                        setReturnedTrue = true
                        delay(70L)
                        if (fieldMatchesExactly(field2, value)) return "TAP+SET_TEXT"
                    }
                }

                // Attempt 3: Clipboard paste fallback for picky OEM dialers (non-sensitive only; always clears clipboard)
                if (!isSensitive) {
                    val cm = getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                    if (cm != null) {
                        val pasted = try {
                            val existing = field2.text?.toString().orEmpty()
                            val hint = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                                field2.hintText?.toString().orEmpty()
                            } else ""
                            if (existing.isNotEmpty() && existing != hint) {
                                val selArgs = Bundle().apply {
                                    putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, 0)
                                    putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, existing.length)
                                }
                                field2.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, selArgs)
                            }
                            val clip = ClipData.newPlainText("ussd", value)
                            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                                clip.description.extras = PersistableBundle().apply {
                                    putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true)
                                }
                            }
                            cm.setPrimaryClip(clip)
                            delay(60L)
                            field2.performAction(AccessibilityNodeInfo.ACTION_PASTE)
                        } finally {
                            runCatching {
                                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                                    cm.clearPrimaryClip()
                                } else {
                                    cm.setPrimaryClip(ClipData.newPlainText("", ""))
                                }
                            }
                        }
                        if (pasted) {
                            delay(60L)
                            if (fieldMatchesExactly(field2, value) || !setReturnedTrue) return "PASTE"
                        }
                    }
                }
            } finally {
                safeRecycle(field2)
            }
        } finally {
            safeRecycle(root2)
        }

        // Some OEM ROMs execute ACTION_SET_TEXT successfully without exposing text readback via Accessibility
        return if (setReturnedTrue) "SET_TEXT(unverified)" else null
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

    // -------------------------------------------------------------------------
    // Send / Reply / Positive button clicking (fresh root + ancestor + gesture tap!)
    // -------------------------------------------------------------------------

    /**
     * Re-fetches the USSD dialog window on each attempt so a Send button that was disabled
     * before typing is picked up as enabled. Falls back to gesture tap and IME_ENTER.
     */
    private suspend fun clickSendButtonWithRetries(): String? {
        val excluded = cancelOnlyLabels.toSet()

        repeat(4) { attempt ->
            val allowDisabledFallback = attempt == 3
            val root = findBestDialogRoot(null, allowLog = false)
            if (root != null) {
                try {
                    val target = findSendButtonNode(root, excluded, allowDisabledFallback)
                    if (target != null) {
                        val desc = describeButton(target)
                        val rect = Rect()
                        target.getBoundsInScreen(rect)
                        try {
                            runCatching { target.refresh() }
                            if (target.isEnabled || allowDisabledFallback) {
                                if (target.performAction(AccessibilityNodeInfo.ACTION_CLICK)) {
                                    return "ACTION_CLICK($desc)"
                                }
                                // Fallback to physical tap at exact button bounds
                                if (!rect.isEmpty && performTapGesture(rect)) {
                                    return "GESTURE_TAP($desc)"
                                }
                            }
                        } finally {
                            safeRecycle(target)
                        }
                    } else if (allowDisabledFallback && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                        // Last resort for button-less keyboard dialogs: trigger IME Enter / Send
                        val field = findEditableNode(root)
                        if (field != null) {
                            try {
                                if (field.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id)) {
                                    return "IME_ENTER"
                                }
                            } finally {
                                safeRecycle(field)
                            }
                        }
                    }
                } finally {
                    safeRecycle(root)
                }
            }
            delay(110L)
        }
        return null
    }

    private fun findSendButtonNode(
        root: AccessibilityNodeInfo,
        excluded: Set<String>,
        allowDisabled: Boolean
    ): AccessibilityNodeInfo? {
        // 1. Primary Send labels (text or contentDescription, exact then contains)
        findButtonByLabels(root, sendLabels, excluded, exactOnly = true, allowDisabled = allowDisabled)?.let { return it }
        // 2. Standard & OEM positive dialog resource IDs (android:id/button1, *:id/send, etc.)
        findButtonByResIds(root, positiveResIdHints, excluded, allowDisabled = allowDisabled)?.let { return it }
        // 3. Fallback OK/Done labels
        findButtonByLabels(root, sendFallbackLabels, excluded, exactOnly = true, allowDisabled = allowDisabled)?.let { return it }
        // 4. Primary Send label partial match (e.g. "Send reply")
        findButtonByLabels(root, sendLabels, excluded, exactOnly = false, allowDisabled = allowDisabled)?.let { return it }
        // 5. Language-agnostic 2-button heuristic (dialog has Cancel + one positive button -> pick rightmost non-cancel)
        return findRightmostNonCancelButton(root, excluded, allowDisabled)
    }

    private fun findButtonByLabels(
        root: AccessibilityNodeInfo,
        labels: List<String>,
        excluded: Set<String>,
        exactOnly: Boolean,
        allowDisabled: Boolean
    ): AccessibilityNodeInfo? {
        var found: AccessibilityNodeInfo? = null
        fun visit(node: AccessibilityNodeInfo, depth: Int) {
            if (found != null || depth > 16) return
            if (!isEditableNode(node)) {
                val txt = node.text?.toString()?.trim()?.lowercase().orEmpty()
                val desc = node.contentDescription?.toString()?.trim()?.lowercase().orEmpty()
                val textIsExcluded = (txt.isNotEmpty() && txt in excluded) || (desc.isNotEmpty() && desc in excluded)
                if (!textIsExcluded) {
                    val matched = labels.any { lbl ->
                        if (exactOnly) txt == lbl || desc == lbl
                        else (txt.isNotEmpty() && txt.length <= 20 && txt.contains(lbl)) ||
                            (desc.isNotEmpty() && desc.length <= 20 && desc.contains(lbl))
                    }
                    if (matched) {
                        val clickable = findClickableAncestor(node, maxHops = 4)
                        if (clickable != null) {
                            if (clickable.isEnabled || allowDisabled) {
                                found = clickable
                                return
                            }
                            safeRecycle(clickable)
                        }
                    }
                }
            }
            for (i in 0 until node.childCount) {
                val child = node.getChild(i) ?: continue
                try {
                    visit(child, depth + 1)
                } finally {
                    safeRecycle(child)
                }
                if (found != null) return
            }
        }
        visit(root, 0)
        return found
    }

    private fun findButtonByResIds(
        root: AccessibilityNodeInfo,
        hints: List<String>,
        excluded: Set<String>,
        allowDisabled: Boolean
    ): AccessibilityNodeInfo? {
        var found: AccessibilityNodeInfo? = null
        fun visit(node: AccessibilityNodeInfo, depth: Int) {
            if (found != null || depth > 16) return
            if (!isEditableNode(node)) {
                val resId = node.viewIdResourceName.orEmpty().lowercase()
                if (resId.isNotEmpty() && hints.any { matchesResIdHint(resId, it) }) {
                    val txt = node.text?.toString()?.trim()?.lowercase().orEmpty()
                    val desc = node.contentDescription?.toString()?.trim()?.lowercase().orEmpty()
                    if (txt !in excluded && desc !in excluded) {
                        val clickable = findClickableAncestor(node, maxHops = 3)
                        if (clickable != null) {
                            if (clickable.isEnabled || allowDisabled) {
                                found = clickable
                                return
                            }
                            safeRecycle(clickable)
                        }
                    }
                }
            }
            for (i in 0 until node.childCount) {
                val child = node.getChild(i) ?: continue
                try {
                    visit(child, depth + 1)
                } finally {
                    safeRecycle(child)
                }
                if (found != null) return
            }
        }
        visit(root, 0)
        return found
    }

    private fun findRightmostNonCancelButton(
        root: AccessibilityNodeInfo,
        excluded: Set<String>,
        allowDisabled: Boolean
    ): AccessibilityNodeInfo? {
        val buttons = ArrayList<Pair<AccessibilityNodeInfo, Rect>>()
        var sawCancel = false
        var cancelNode: AccessibilityNodeInfo? = null

        fun visit(node: AccessibilityNodeInfo, depth: Int) {
            if (depth > 16) return
            val cls = node.className?.toString().orEmpty()
            val isBtn = cls.endsWith("Button", ignoreCase = true)
            val txt = node.text?.toString()?.trim()?.lowercase().orEmpty()
            val resId = node.viewIdResourceName.orEmpty().lowercase()
            val isCancel = !isEditableNode(node) &&
                (txt in excluded || negativeResIdHints.any { matchesResIdHint(resId, it) })

            if (isCancel && (isBtn || node.isClickable || hasClickableParent(node, 2))) {
                sawCancel = true
                if (cancelNode == null) {
                    cancelNode = findClickableAncestor(node, maxHops = 2)
                }
            } else if (isBtn && !isEditableNode(node) && node.isClickable && node.isVisibleToUser) {
                if (node.isEnabled || allowDisabled) {
                    val r = Rect()
                    node.getBoundsInScreen(r)
                    if (!r.isEmpty) buttons.add(copyNode(node) to r)
                }
            }
            for (i in 0 until node.childCount) {
                val child = node.getChild(i) ?: continue
                try {
                    visit(child, depth + 1)
                } finally {
                    safeRecycle(child)
                }
            }
        }

        visit(root, 0)

        // Fallback for custom OEM dialogs whose Send/Cancel buttons are clickable TextViews/ViewGroups
        if (buttons.isEmpty() && cancelNode != null) {
            val bar = cancelNode?.parent
            if (bar != null) {
                try {
                    val cancelRect = Rect()
                    cancelNode?.getBoundsInScreen(cancelRect)
                    for (i in 0 until bar.childCount) {
                        val sib = bar.getChild(i) ?: continue
                        try {
                            if (isEditableNode(sib) || !sib.isVisibleToUser) continue
                            val sr = Rect()
                            sib.getBoundsInScreen(sr)
                            if (sr.isEmpty || sr == cancelRect) continue
                            val stxt = sib.text?.toString()?.trim()?.lowercase().orEmpty()
                            if (stxt in excluded) continue
                            if (sib.isClickable && (sib.isEnabled || allowDisabled)) {
                                buttons.add(copyNode(sib) to sr)
                            }
                        } finally {
                            safeRecycle(sib)
                        }
                    }
                } finally {
                    safeRecycle(bar)
                }
            }
        }
        safeRecycle(cancelNode)

        if (buttons.isEmpty()) return null

        // Only use heuristic when there's a Cancel counterpart OR 1-2 clear Buttons in an input dialog
        if (!sawCancel && buttons.size > 2) {
            buttons.forEach { safeRecycle(it.first) }
            return null
        }

        // Positive action button is conventionally bottom-most / right-most (LTR)
        buttons.sortWith(compareByDescending<Pair<AccessibilityNodeInfo, Rect>> { it.second.centerY() / 40 }
            .thenByDescending { it.second.centerX() })
        val winner = buttons[0].first
        for (i in 1 until buttons.size) {
            safeRecycle(buttons[i].first)
        }
        return winner
    }

    private fun clickMatchingButton(
        root: AccessibilityNodeInfo,
        labels: List<String>,
        isPositive: Boolean
    ): String? {
        val excluded = if (isPositive) cancelOnlyLabels.toSet() else emptySet()
        val idHints = if (isPositive) positiveResIdHints else negativeResIdHints
        val node = findButtonByLabels(root, labels, excluded, exactOnly = true, allowDisabled = false)
            ?: findButtonByResIds(root, idHints, excluded, allowDisabled = false)
            ?: return null
        return try {
            val label = describeButton(node)
            if (node.performAction(AccessibilityNodeInfo.ACTION_CLICK)) label else null
        } finally {
            safeRecycle(node)
        }
    }

    private fun findClickableAncestor(node: AccessibilityNodeInfo, maxHops: Int): AccessibilityNodeInfo? {
        val cls = node.className?.toString().orEmpty()
        if (node.isClickable || cls.endsWith("Button", ignoreCase = true)) {
            return copyNode(node)
        }
        var cur = node.parent
        var hops = 0
        while (cur != null && hops < maxHops) {
            if (cur.isClickable) return cur
            val next = cur.parent
            safeRecycle(cur)
            cur = next
            hops++
        }
        safeRecycle(cur)
        return null
    }

    private fun matchesResIdHint(resIdLower: String, hint: String): Boolean {
        val shortName = resIdLower.substringAfter(":id/", resIdLower)
        return shortName == hint ||
            shortName.endsWith("_$hint") ||
            shortName.startsWith("${hint}_") ||
            shortName.contains("_${hint}_")
    }

    private fun describeButton(node: AccessibilityNodeInfo): String {
        val txt = node.text?.toString()?.trim().orEmpty()
        if (txt.isNotEmpty()) return txt.take(24)
        val desc = node.contentDescription?.toString()?.trim().orEmpty()
        if (desc.isNotEmpty()) return desc.take(24)
        val id = node.viewIdResourceName.orEmpty().substringAfter(":id/", "")
        return id.ifEmpty { node.className?.toString()?.substringAfterLast('.').orEmpty() }
    }

    private fun isCarrierErrorText(text: String): Boolean {
        val lower = text.lowercase()
        return carrierErrorPatterns.any { lower.contains(it) }
    }

    private fun copyNode(node: AccessibilityNodeInfo): AccessibilityNodeInfo {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            AccessibilityNodeInfo(node)
        } else {
            @Suppress("DEPRECATION")
            AccessibilityNodeInfo.obtain(node)
        }
    }

    private fun safeRecycle(node: AccessibilityNodeInfo?) {
        if (node == null) return
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            @Suppress("DEPRECATION")
            runCatching { node.recycle() }
        }
    }
}
