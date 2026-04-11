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

@AndroidEntryPoint
class UssdAccessibilityService : AccessibilityService() {

    @Inject lateinit var stateManager: AccessibilityStateManager
    @Inject lateinit var repository: UssdRepository
    @Inject lateinit var settingsManager: SettingsManager
    @Inject lateinit var logger: AppLogger

    private val job = SupervisorJob()
    private val scope = CoroutineScope(Dispatchers.IO + job)

    override fun onAccessibilityEvent(event: AccessibilityEvent) {
        if (event.eventType != AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) return
        
        val nodeInfo = event.source ?: return
        val currentReq = stateManager.currentRequest.value ?: return

        // Scrape entire dialog map
        val extractedText = extractTextFromNode(nodeInfo)
        logger.d("A11y Scraper", "Scraped Dialog: \\n$extractedText")

        val nextStep = stateManager.getNextStep()

        if (nextStep != null) {
            // It's a multi-step. Look for input boxes.
            // On standard Android, USSD inputs often map to EditTexts inside phone dialers.
            val inputNodes = findNodesByClassName(nodeInfo, "android.widget.EditText")
            if (inputNodes.isNotEmpty()) {
                val inputNode = inputNodes[0]
                val arguments = Bundle()
                arguments.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, nextStep)
                inputNode.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, arguments)
                logger.d("A11y Engine", "Inserted step: $nextStep")
            }

            // Click the Send/Ok button
            val sendButtons = findNodesByText(nodeInfo, "Send", "SEND", "Ok", "OK", "Reply")
            if (sendButtons.isNotEmpty()) {
                sendButtons[0].performAction(AccessibilityNodeInfo.ACTION_CLICK)
                logger.d("A11y Engine", "Clicked Send Action")
            }
        } else {
            // Session is complete or single-step
            logger.d("A11y Engine", "Session complete. Pushing to repository.")
            
            // Auto click cancel or OK to dismiss the dialog off screen
            val dismissButtons = findNodesByText(nodeInfo, "Cancel", "CANCEL", "Ok", "OK")
            if (dismissButtons.isNotEmpty()) {
                dismissButtons[0].performAction(AccessibilityNodeInfo.ACTION_CLICK)
            }
            
            scope.launch {
                val token = settingsManager.authTokenFlow.first()
                repository.saveAndSendResult(currentReq.executionId, "success", extractedText, token)
                stateManager.clearSession()
            }
        }
    }

    override fun onInterrupt() {}

    override fun onUnbind(intent: Intent?): Boolean {
        job.cancel()
        return super.onUnbind(intent)
    }

    private fun extractTextFromNode(nodeInfo: AccessibilityNodeInfo): String {
        val sb = java.lang.StringBuilder()
        if (nodeInfo.text != null) {
            sb.append(nodeInfo.text).append("\n")
        }
        for (i in 0 until nodeInfo.childCount) {
            val child = nodeInfo.getChild(i)
            if (child != null) {
                sb.append(extractTextFromNode(child))
                child.recycle()
            }
        }
        return sb.toString()
    }

    private fun findNodesByClassName(node: AccessibilityNodeInfo, className: String): List<AccessibilityNodeInfo> {
        val list = mutableListOf<AccessibilityNodeInfo>()
        if (node.className == className) {
            list.add(node)
        }
        for (i in 0 until node.childCount) {
            val child = node.getChild(i)
            if (child != null) {
                list.addAll(findNodesByClassName(child, className))
                child.recycle()
            }
        }
        return list
    }

    private fun findNodesByText(node: AccessibilityNodeInfo, vararg searchTexts: String): List<AccessibilityNodeInfo> {
        val list = mutableListOf<AccessibilityNodeInfo>()
        if (node.text != null && searchTexts.any { it == node.text.toString() }) {
            list.add(node)
        }
        for (i in 0 until node.childCount) {
            val child = node.getChild(i)
            if (child != null) {
                list.addAll(findNodesByText(child, *searchTexts))
                child.recycle()
            }
        }
        return list
    }
}
