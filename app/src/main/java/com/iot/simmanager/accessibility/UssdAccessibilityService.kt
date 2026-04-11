package com.iot.simmanager.accessibility

import android.accessibilityservice.AccessibilityService
import android.util.Log
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo

class UssdAccessibilityService : AccessibilityService() {

    override fun onAccessibilityEvent(event: AccessibilityEvent) {
        if (event.eventType == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) {
            val nodeInfo = event.source ?: return
            
            val textToLog = extractTextFromNode(nodeInfo)
            Log.d("UssdAccessibility", "Dialog Text: $textToLog")
            
            // Try inserting "1" if there's an input form (naive implementation for demo)
            val inputBoxes = nodeInfo.findAccessibilityNodeInfosByViewId("com.android.phone:id/input_field")
            if (inputBoxes.isNotEmpty()) {
                // Here we would input the 'current_step' from our saved state
            }
            
            // In a production environment this should match the execution state
            // and click the "Send" or "Cancel" button appropriately.
            // Since UI hierarchies vary per OEM, this involves heuristic scanning of texts 
            // e.g. looking for "Send", "Reply", "Ok".
        }
    }

    override fun onInterrupt() {}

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
}
