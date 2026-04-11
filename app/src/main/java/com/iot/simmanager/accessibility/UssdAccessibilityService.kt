package com.iot.simmanager.accessibility

import android.accessibilityservice.AccessibilityService
import android.content.Intent
import android.os.Bundle
import android.os.SystemClock
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import com.iot.simmanager.data.local.SettingsManager
import com.iot.simmanager.domain.repository.UssdRepository
import com.iot.simmanager.utils.AppLogger
import dagger.hilt.android.AndroidEntryPoint
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import javax.inject.Inject

@AndroidEntryPoint
class UssdAccessibilityService : AccessibilityService() {

    @Inject lateinit var stateManager: AccessibilityStateManager
    @Inject lateinit var repository: UssdRepository
    @Inject lateinit var settingsManager: SettingsManager
    @Inject lateinit var logger: AppLogger

    private val job = SupervisorJob()
    private val scope = CoroutineScope(Dispatchers.IO + job)

    // Dedup: ignore repeated dialogs with the same text within 3 seconds
    private var lastProcessedText = ""
    private var lastProcessedTime = 0L

    // Step cooldown: after entering a step, ignore events for 2s to let UI settle
    private var stepCooldownUntil = 0L

    // Known carrier/OEM dialer packages that host USSD response dialogs
    private val ussdPackages = setOf(
        "com.android.phone",
        "com.android.dialer",
        "com.samsung.android.dialer",
        "com.samsung.android.incallui",
        "com.google.android.dialer",
        "com.android.incallui",
        "com.huawei.phone",
        "com.motorola.incallui",
        "com.oneplus.dialer",
        "com.coloros.phone"
    )

    companion object {
        var instance: UssdAccessibilityService? = null
    }

    override fun onServiceConnected() {
        instance = this
        logger.d("A11y", "✅ Accessibility Service connected")
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent) {
        if (event.eventType != AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED &&
            event.eventType != AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED) return

        val pkg = event.packageName?.toString() ?: return
        if (pkg !in ussdPackages) return

        // ── STEP COOLDOWN ──────────────────────────────────────────────
        // After we send a step, ignore all events for 2 seconds to let the
        // carrier's USSD dialog settle into its next state. Without this,
        // the same step gets entered multiple times on duplicate events.
        val now = SystemClock.elapsedRealtime()
        if (now < stepCooldownUntil) {
            logger.d("A11y", "Cooldown active — ignoring event from $pkg")
            return
        }

        val root = rootInActiveWindow ?: return
        try {
            processWindow(root, pkg, now)
        } finally {
            root.recycle()
        }
    }

    private fun processWindow(root: AccessibilityNodeInfo, pkg: String, now: Long) {
        val allText = extractAllText(root).trim()
        if (allText.isBlank()) return

        // ── TEXT DEDUP ─────────────────────────────────────────────────
        // Reject if we already processed this exact text in the last 3 seconds
        if (allText == lastProcessedText && now - lastProcessedTime < 3000) return

        val activeRequest = stateManager.currentRequest.value ?: return

        // ── IN-FLIGHT GUARD ────────────────────────────────────────────
        // If a step is currently being sent, do nothing until confirmStepDelivered() is called
        if (stateManager.stepInFlight) {
            logger.d("A11y", "Step in-flight — skipping event")
            return
        }

        lastProcessedText = allText
        lastProcessedTime = now
        logger.d("A11y", "[$pkg] ${activeRequest.executionId}: ${allText.take(100)}")

        val nextStep = stateManager.peekNextStep()

        if (nextStep != null) {
            // ── ENTER STEP ─────────────────────────────────────────────
            logger.d("A11y", "Entering step '$nextStep' for ${activeRequest.executionId}")

            // Lock — prevents any re-entry until we confirm delivery
            stateManager.markStepInFlight()

            // Set 2-second cooldown so content-changed events from the UI update don't re-trigger
            stepCooldownUntil = SystemClock.elapsedRealtime() + 2000L

            val entered = enterText(root, nextStep)

            if (entered) {
                // Small delay so the UI registers the input before we click Send
                scope.launch {
                    delay(300)
                    // Re-read root since time has passed
                    val freshRoot = rootInActiveWindow
                    if (freshRoot != null) {
                        clickSend(freshRoot)
                        freshRoot.recycle()
                    }
                    // Confirm step delivered — index advances
                    stateManager.confirmStepDelivered()
                    logger.d("A11y", "Step '$nextStep' delivered ✓")
                }
            } else {
                // Couldn't enter it — release lock without advancing
                stateManager.markStepInFlight().also { }
                // Actually release by calling confirm to unblock
                stateManager.confirmStepDelivered()
                logger.e("A11y", "Could not enter step '$nextStep' — no EditText or matching button found")
            }

        } else {
            // ── FINAL RESPONSE ──────────────────────────────────────────
            // All steps exhausted — this is the terminal USSD reply
            logger.d("A11y", "✅ Final response for ${activeRequest.executionId}: ${allText.take(80)}")

            // Dismiss the dialog
            clickDismiss(root)

            scope.launch {
                val token = settingsManager.authTokenFlow.first()
                repository.saveAndSendResult(
                    activeRequest.executionId,
                    "success",
                    allText,
                    token
                )
                stateManager.clearSession()
                lastProcessedText = ""
                stepCooldownUntil = 0L
                logger.d("A11y", "Result sent ✓ for ${activeRequest.executionId}")
            }
        }
    }

    // ─── Force capture (called by Tier 3 watchdog) ────────────────────────────

    fun forceCaptureFallback(executionId: String, token: String) {
        logger.d("A11y", "⏱ Force-capture for $executionId")
        try {
            val root = rootInActiveWindow
            if (root != null) {
                val text = extractAllText(root).trim()
                root.recycle()
                if (text.isNotBlank() && text != lastProcessedText) {
                    scope.launch {
                        repository.saveAndSendResult(executionId, "success_forced", text, token)
                        stateManager.clearSession()
                        lastProcessedText = ""
                    }
                    return
                }
            }
            scope.launch {
                repository.saveAndSendResult(
                    executionId, "timeout",
                    "No USSD dialog captured after 30s. The carrier may have responded silently.", token
                )
                stateManager.clearSession()
            }
        } catch (e: Exception) {
            logger.e("A11y", "Force-capture error: ${e.message}")
        }
    }

    // ─── Input actions ────────────────────────────────────────────────────────

    /**
     * Enters text into the USSD dialog. Returns true if input was delivered.
     * Strategy 1: EditText → ACTION_SET_TEXT (for free-form input like account numbers, pins)
     * Strategy 2: Click a button matching the step label (for numbered menus like "1", "2")
     */
    private fun enterText(root: AccessibilityNodeInfo, text: String): Boolean {
        // Strategy 1: EditText (free-form input)
        val editTexts = findNodesByClassName(root, "android.widget.EditText")
        if (editTexts.isNotEmpty()) {
            val args = Bundle()
            args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
            val ok = editTexts[0].performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
            logger.d("A11y", "EditText SET_TEXT '$text' ok=$ok")
            return ok
        }

        // Strategy 2: Click numbered menu button (e.g., "1" for option 1)
        val btn = findClickableByExactText(root, text)
        if (btn != null) {
            val ok = btn.performAction(AccessibilityNodeInfo.ACTION_CLICK)
            logger.d("A11y", "Button click '$text' ok=$ok")
            return ok
        }

        return false
    }

    private fun clickSend(root: AccessibilityNodeInfo) {
        val sendLabels = listOf("Send", "SEND", "Reply", "OK", "Ok", "Confirm", "Submit",
            "পাঠান", "ঠিক আছে", "لإرسال")
        for (label in sendLabels) {
            val nodes = root.findAccessibilityNodeInfosByText(label)
            if (!nodes.isNullOrEmpty()) {
                val clickable = nodes.mapNotNull { findClickableParent(it) }.firstOrNull()
                if (clickable != null) {
                    clickable.performAction(AccessibilityNodeInfo.ACTION_CLICK)
                    logger.d("A11y", "Clicked send: $label")
                    return
                }
            }
        }
    }

    private fun clickDismiss(root: AccessibilityNodeInfo) {
        val dismissLabels = listOf("Cancel", "CANCEL", "Close", "OK", "Ok", "Done", "বাতিল")
        for (label in dismissLabels) {
            val nodes = root.findAccessibilityNodeInfosByText(label)
            if (!nodes.isNullOrEmpty()) {
                val clickable = nodes.mapNotNull { findClickableParent(it) }.firstOrNull()
                if (clickable != null) {
                    clickable.performAction(AccessibilityNodeInfo.ACTION_CLICK)
                    return
                }
            }
        }
    }

    // ─── Node traversal ───────────────────────────────────────────────────────

    private fun findNodesByClassName(node: AccessibilityNodeInfo, className: String): List<AccessibilityNodeInfo> {
        val result = mutableListOf<AccessibilityNodeInfo>()
        if (node.className?.toString() == className) result.add(node)
        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            result.addAll(findNodesByClassName(child, className))
        }
        return result
    }

    /** Exact text match only — prevents clicking "12" when looking for "1" */
    private fun findClickableByExactText(node: AccessibilityNodeInfo, text: String): AccessibilityNodeInfo? {
        val nodeText = node.text?.toString()?.trim()
        if (node.isClickable && nodeText == text) return node
        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            val result = findClickableByExactText(child, text)
            if (result != null) return result
            child.recycle()
        }
        return null
    }

    private fun findClickableParent(node: AccessibilityNodeInfo): AccessibilityNodeInfo? {
        var current: AccessibilityNodeInfo? = node
        while (current != null) {
            if (current.isClickable) return current
            current = current.parent
        }
        return null
    }

    private fun extractAllText(node: AccessibilityNodeInfo): String {
        val sb = StringBuilder()
        if (!node.text.isNullOrBlank()) sb.append(node.text).append("\n")
        else if (!node.contentDescription.isNullOrBlank()) sb.append(node.contentDescription).append("\n")
        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            sb.append(extractAllText(child))
            child.recycle()
        }
        return sb.toString()
    }

    // ─── Lifecycle ────────────────────────────────────────────────────────────

    override fun onInterrupt() {}

    override fun onDestroy() {
        instance = null
        job.cancel()
        super.onDestroy()
    }

    override fun onUnbind(intent: Intent?): Boolean {
        instance = null
        job.cancel()
        return super.onUnbind(intent)
    }
}
