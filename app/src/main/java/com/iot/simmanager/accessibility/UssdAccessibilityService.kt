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
 * Promiscuous USSD scraper — listens to ALL packages for USSD-style dialogs.
 *
 * Supports all carrier phone apps:
 *   com.android.phone, com.android.dialer, com.samsung.android.dialer,
 *   com.google.android.dialer, com.android.incallui
 *
 * Three capture modes:
 *   1. Active session  — triggered by our BackgroundService, has executionId
 *   2. Passive capture — dialog detected but no active session (still logs to server)
 *   3. Timeout rescue  — BackgroundService can call forceCapture() after a delay
 */
@AndroidEntryPoint
class UssdAccessibilityService : AccessibilityService() {

    @Inject lateinit var stateManager: AccessibilityStateManager
    @Inject lateinit var repository: UssdRepository
    @Inject lateinit var settingsManager: SettingsManager
    @Inject lateinit var logger: AppLogger

    private val job = SupervisorJob()
    private val scope = CoroutineScope(Dispatchers.IO + job)

    // Dedup: avoid processing the same dialog twice
    private var lastCapturedText = ""

    // Known carrier phone apps that show USSD dialogs
    private val phonePackages = setOf(
        "com.android.phone",
        "com.android.dialer",
        "com.samsung.android.dialer",
        "com.samsung.android.incallui",
        "com.google.android.dialer",
        "com.android.incallui",
        "com.huawei.phone",
        "com.motorola.incallui",
        "com.oneplus.dialer"
    )

    override fun onAccessibilityEvent(event: AccessibilityEvent) {
        val pkg = event.packageName?.toString() ?: return

        // Only process events from phone/dialer packages — prevents performance impact
        if (pkg !in phonePackages) return

        val eventType = event.eventType
        if (eventType != AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED &&
            eventType != AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED) return

        val nodeInfo = event.source ?: return

        val text = extractAllText(nodeInfo).trim()
        if (text.isBlank()) return
        if (text == lastCapturedText) return  // duplicate event, skip

        logger.d("A11y", "[$pkg] Dialog text: ${text.take(100)}")

        // Check if this looks like a USSD response (has meaningful content, not just dialer chrome)
        if (!looksLikeUssdDialog(nodeInfo, text)) return

        lastCapturedText = text

        val activeRequest = stateManager.currentRequest.value

        if (activeRequest != null) {
            // We have an active session — handle multi-step or final response
            handleActiveSession(activeRequest, nodeInfo, text)
        } else {
            // No active session but USSD dialog appeared — passive capture
            // This handles cases where the dialer was already open when a USSD ran
            logger.d("A11y", "Passive USSD capture (no active session): $text")
            scope.launch {
                val token = settingsManager.authTokenFlow.first()
                repository.saveAndSendResult(
                    "passive_${System.currentTimeMillis()}",
                    "captured_passive",
                    text,
                    token
                )
            }
        }
    }

    private fun handleActiveSession(
        request: com.iot.simmanager.data.remote.models.UssdRequest,
        nodeInfo: AccessibilityNodeInfo,
        text: String
    ) {
        val nextStep = stateManager.getNextStep()

        if (nextStep != null) {
            logger.d("A11y", "Multi-step: entering '$nextStep'")

            // Try EditText first
            val editTexts = findByClass(nodeInfo, "android.widget.EditText")
            if (editTexts.isNotEmpty()) {
                val args = Bundle()
                args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, nextStep)
                editTexts[0].performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
                logger.d("A11y", "Text inserted: $nextStep")
            } else {
                // Some carriers have button menus — find a button matching the step number
                val btn = findClickableWithText(nodeInfo, nextStep)
                if (btn != null) {
                    btn.performAction(AccessibilityNodeInfo.ACTION_CLICK)
                    logger.d("A11y", "Clicked menu button: $nextStep")
                }
            }

            // Press Send/Reply/OK after inserting text
            clickSendButton(nodeInfo)

        } else {
            // All steps done — this IS the final response
            logger.d("A11y", "✅ Final response for ${request.executionId}: $text")

            // Dismiss the dialog
            clickDismissButton(nodeInfo)

            scope.launch {
                val token = settingsManager.authTokenFlow.first()
                repository.saveAndSendResult(request.executionId, "success", text, token)
                stateManager.clearSession()
                lastCapturedText = ""
                logger.d("A11y", "Result sent for ${request.executionId}")
            }
        }
    }

    /**
     * Called by BackgroundService's timeout watchdog to force-read the current screen.
     * Scans all windows currently visible and looks for USSD content.
     */
    fun forceCaptureFallback(executionId: String, token: String) {
        logger.d("A11y", "Force-capture triggered for $executionId")
        try {
            val allWindows = windows ?: return
            for (window in allWindows) {
                val root = window.root ?: continue
                val text = extractAllText(root).trim()
                root.recycle()

                if (text.isNotBlank() && looksLikeUssdText(text)) {
                    logger.d("A11y", "Force-capture found text: $text")
                    scope.launch {
                        repository.saveAndSendResult(executionId, "success_forced", text, token)
                        stateManager.clearSession()
                        lastCapturedText = ""
                    }
                    return
                }
            }
            // Nothing found — report timeout
            scope.launch {
                repository.saveAndSendResult(
                    executionId, "timeout",
                    "No USSD dialog captured after timeout. The carrier may have processed it silently, or Accessibility Service missed the window.", token
                )
                stateManager.clearSession()
            }
        } catch (e: Exception) {
            logger.e("A11y", "Force-capture error: ${e.message}")
        }
    }

    // --- Dialog detection heuristics ---

    private fun looksLikeUssdDialog(node: AccessibilityNodeInfo, text: String): Boolean {
        // Must have a button (Cancel/OK/Send) — raw screens without buttons are not USSD dialogs
        val hasButton = findClickableWithText(node,
            "Cancel", "OK", "Ok", "Send", "Reply", "Close", "Dismiss") != null
        // Text should have real carrier content (not just "Phone" or empty)
        val hasContent = text.length > 3 && !text.equals("Phone", ignoreCase = true)
        return hasButton && hasContent
    }

    private fun looksLikeUssdText(text: String): Boolean {
        return text.length > 5 && (
            text.contains("balance", ignoreCase = true) ||
            text.contains("taka", ignoreCase = true) ||
            text.contains("BDT", ignoreCase = true) ||
            text.contains("MB", ignoreCase = true) ||
            text.contains("GB", ignoreCase = true) ||
            text.contains("minutes", ignoreCase = true) ||
            text.contains("credit", ignoreCase = true) ||
            text.any { it.isDigit() } // any number is likely a USSD response
        )
    }

    // --- UI interaction helpers ---

    private fun clickSendButton(node: AccessibilityNodeInfo) {
        val sendLabels = listOf("Send", "SEND", "Reply", "OK", "Ok", "Confirm", "Submit", "Dial",
            "পাঠান", "লিখুন", "ঠিক আছে")
        for (label in sendLabels) {
            val btn = findClickableWithText(node, label)
            if (btn != null) {
                btn.performAction(AccessibilityNodeInfo.ACTION_CLICK)
                logger.d("A11y", "Clicked: $label")
                return
            }
        }
    }

    private fun clickDismissButton(node: AccessibilityNodeInfo) {
        val dismissLabels = listOf("Cancel", "CANCEL", "Close", "OK", "Ok", "Dismiss", "Done",
            "বাতিল", "ঠিক আছে")
        for (label in dismissLabels) {
            val btn = findClickableWithText(node, label)
            if (btn != null) {
                btn.performAction(AccessibilityNodeInfo.ACTION_CLICK)
                return
            }
        }
    }

    // --- Node traversal ---

    private fun extractAllText(node: AccessibilityNodeInfo): String {
        val sb = StringBuilder()
        if (!node.text.isNullOrBlank()) sb.append(node.text).append("\n")
        if (!node.contentDescription.isNullOrBlank()) sb.append(node.contentDescription).append("\n")
        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            sb.append(extractAllText(child))
            child.recycle()
        }
        return sb.toString()
    }

    private fun findByClass(node: AccessibilityNodeInfo, className: String): List<AccessibilityNodeInfo> {
        val list = mutableListOf<AccessibilityNodeInfo>()
        if (node.className?.toString() == className) list.add(node)
        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            list.addAll(findByClass(child, className))
        }
        return list
    }

    private fun findClickableWithText(node: AccessibilityNodeInfo, vararg labels: String): AccessibilityNodeInfo? {
        val nodeText = node.text?.toString() ?: ""
        val nodeDesc = node.contentDescription?.toString() ?: ""
        if (node.isClickable && labels.any {
                nodeText.contains(it, ignoreCase = true) || nodeDesc.contains(it, ignoreCase = true)
            }) return node
        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            val result = findClickableWithText(child, *labels)
            if (result != null) return result
            child.recycle()
        }
        return null
    }

    override fun onInterrupt() {}

    override fun onUnbind(intent: Intent?): Boolean {
        job.cancel()
        return super.onUnbind(intent)
    }

    companion object {
        // Singleton ref so BackgroundService can call forceCaptureFallback()
        var instance: UssdAccessibilityService? = null
    }

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
        logger.d("A11y", "Service connected and ready")
    }

    override fun onDestroy() {
        instance = null
        job.cancel()
        super.onDestroy()
    }
}
