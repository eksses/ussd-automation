package com.iot.simmanager.accessibility

import android.accessibilityservice.AccessibilityService
import android.content.Intent
import android.os.Bundle
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import com.iot.simmanager.data.local.SettingsManager
import com.iot.simmanager.domain.repository.UssdRepository
import com.iot.simmanager.utils.AppLogger
import dagger.hilt.android.AndroidEntryPoint
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import javax.inject.Inject

/**
 * USSD Dialog Scraper — the correct working implementation.
 *
 * KEY INSIGHT: ALWAYS use rootInActiveWindow, NOT event.source.
 * event.source can be a partial subtree or recycled; rootInActiveWindow
 * gives the full, live accessibility tree of the active window.
 *
 * Works by detecting AlertDialog-style popups from telephony packages.
 */
@AndroidEntryPoint
class UssdAccessibilityService : AccessibilityService() {

    @Inject lateinit var stateManager: AccessibilityStateManager
    @Inject lateinit var repository: UssdRepository
    @Inject lateinit var settingsManager: SettingsManager
    @Inject lateinit var logger: AppLogger

    private val job = SupervisorJob()
    private val scope = CoroutineScope(Dispatchers.IO + job)

    private var lastProcessedText = ""
    private var lastProcessedTime = 0L

    // The telephony stack / dialer packages that show USSD dialogs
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
        "com.coloros.phone",
        "com.sonyericsson.android.socialphonebook"
    )

    companion object {
        var instance: UssdAccessibilityService? = null
    }

    override fun onServiceConnected() {
        instance = this
        logger.d("A11y", "✅ Accessibility Service CONNECTED and ready")
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent) {
        // Only react to window changes (when a new dialog appears)
        if (event.eventType != AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED &&
            event.eventType != AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED) return

        val pkg = event.packageName?.toString() ?: return
        if (pkg !in ussdPackages) return

        // CRITICAL: Use rootInActiveWindow, not event.source
        val root = rootInActiveWindow ?: return

        try {
            processWindow(root, pkg)
        } finally {
            root.recycle()
        }
    }

    private fun processWindow(root: AccessibilityNodeInfo, pkg: String) {
        // Extract all text from the entire window tree
        val allText = extractAllText(root).trim()

        if (allText.isBlank()) return

        // Deduplicate — same dialog firing multiple times
        val now = System.currentTimeMillis()
        if (allText == lastProcessedText && now - lastProcessedTime < 3000) return
        lastProcessedText = allText
        lastProcessedTime = now

        val activeRequest = stateManager.currentRequest.value
        logger.d("A11y", "[$pkg] Window text (${allText.length} chars): ${allText.take(120)}")

        if (activeRequest == null) {
            // No active session — log passively (could be any USSD dialog)
            logger.d("A11y", "Passive capture — no active session")
            return
        }

        val nextStep = stateManager.getNextStep()

        if (nextStep != null) {
            // Multi-step: enter input and click Send
            logger.d("A11y", "Entering step '$nextStep' for ${activeRequest.executionId}")
            enterText(root, nextStep)
            clickButton(root, "Send", "Reply", "OK", "Ok", "পাঠান", "لإرسال")
        } else {
            // Final response — send to server, dismiss dialog
            logger.d("A11y", "✅ Got final USSD response for ${activeRequest.executionId}: ${allText.take(80)}")

            clickButton(root, "Cancel", "Close", "OK", "Ok", "Dismiss", "Done", "بستن", "বাতিল")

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
                logger.d("A11y", "Result sent ✓ for ${activeRequest.executionId}")
            }
        }
    }

    /**
     * Called by BackgroundUssdService timeout watchdog.
     * Proactively reads all visible windows.
     */
    fun forceCaptureFallback(executionId: String, token: String) {
        logger.d("A11y", "⏱ Force-capture triggered for $executionId")

        try {
            val root = rootInActiveWindow
            if (root != null) {
                val text = extractAllText(root).trim()
                root.recycle()

                if (text.isNotBlank() && text != lastProcessedText) {
                    logger.d("A11y", "Force-capture found text: ${text.take(100)}")
                    scope.launch {
                        repository.saveAndSendResult(executionId, "success_forced", text, token)
                        stateManager.clearSession()
                        lastProcessedText = ""
                    }
                    return
                }
            }

            // Nothing on screen — timeout
            scope.launch {
                repository.saveAndSendResult(
                    executionId, "timeout",
                    "All fallbacks exhausted. Dialer was opened but no USSD dialog was detected on screen. " +
                            "The carrier may have responded silently, or the dialog closed before it was captured.",
                    token
                )
                stateManager.clearSession()
            }
        } catch (e: Exception) {
            logger.e("A11y", "Force-capture error: ${e.message}")
        }
    }

    // ─── Input helpers ────────────────────────────────────────────────────────

    private fun enterText(root: AccessibilityNodeInfo, text: String) {
        // Strategy 1: Find EditText by class name traversal (no built-in API for this)
        val editTexts = findNodesByClassName(root, "android.widget.EditText")
        if (editTexts.isNotEmpty()) {
            val args = Bundle()
            args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
            editTexts[0].performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
            logger.d("A11y", "Set EditText: $text")
            return
        }

        // Strategy 2: Click a button whose text matches the step (menu-style USSD)
        val btn = findNodeByText(root, text)
        if (btn != null && btn.isClickable) {
            btn.performAction(AccessibilityNodeInfo.ACTION_CLICK)
            logger.d("A11y", "Clicked menu option: $text")
        }
    }

    /** Traverses node tree to find all nodes matching a specific class name */
    private fun findNodesByClassName(node: AccessibilityNodeInfo, className: String): List<AccessibilityNodeInfo> {
        val result = mutableListOf<AccessibilityNodeInfo>()
        if (node.className?.toString() == className) result.add(node)
        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            result.addAll(findNodesByClassName(child, className))
        }
        return result
    }

    private fun clickButton(root: AccessibilityNodeInfo, vararg labels: String) {
        for (label in labels) {
            val nodes = root.findAccessibilityNodeInfosByText(label)
            if (!nodes.isNullOrEmpty()) {
                // Find the clickable one (might be a parent)
                val clickable = nodes.map { findClickableParent(it) }.firstOrNull { it != null }
                if (clickable != null) {
                    clickable.performAction(AccessibilityNodeInfo.ACTION_CLICK)
                    logger.d("A11y", "Clicked button: $label")
                    return
                }
            }
        }
    }

    private fun findClickableParent(node: AccessibilityNodeInfo?): AccessibilityNodeInfo? {
        var current = node
        while (current != null) {
            if (current.isClickable) return current
            current = current.parent
        }
        return null
    }

    private fun findNodeByText(root: AccessibilityNodeInfo, text: String): AccessibilityNodeInfo? {
        val nodes = root.findAccessibilityNodeInfosByText(text)
        return nodes?.firstOrNull()
    }

    // ─── Text extraction ──────────────────────────────────────────────────────

    private fun extractAllText(node: AccessibilityNodeInfo): String {
        val sb = StringBuilder()
        extractTextRecursive(node, sb)
        return sb.toString()
    }

    private fun extractTextRecursive(node: AccessibilityNodeInfo, sb: StringBuilder) {
        val text = node.text
        val desc = node.contentDescription
        if (!text.isNullOrBlank()) sb.append(text).append("\n")
        else if (!desc.isNullOrBlank()) sb.append(desc).append("\n")

        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            extractTextRecursive(child, sb)
            child.recycle()
        }
    }

    // ─── Lifecycle ────────────────────────────────────────────────────────────

    override fun onInterrupt() {
        logger.d("A11y", "Service interrupted")
    }

    override fun onDestroy() {
        instance = null
        job.cancel()
        super.onDestroy()
    }

    override fun onUnbind(intent: Intent?): Boolean {
        job.cancel()
        instance = null
        return super.onUnbind(intent)
    }
}
