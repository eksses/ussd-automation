package com.iot.simmanager.accessibility

import com.iot.simmanager.data.remote.models.UssdRequest
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Manages the state of an in-progress multi-step USSD session.
 *
 * CRITICAL: getNextStep() uses a PEEK+CONFIRM model to prevent ghost inputs:
 *   1. peekNextStep()  → returns next step WITHOUT advancing the index
 *   2. confirmStepDelivered() → advances the index AFTER the step was actually sent
 *
 * Previously getNextStep() advanced immediately, so duplicate events
 * (TYPE_WINDOW_CONTENT_CHANGED fires ~10x per interaction) caused the same
 * step to be sent multiple times, or different steps to be sent out of order.
 */
@Singleton
class AccessibilityStateManager @Inject constructor() {

    private val _currentRequest = MutableStateFlow<UssdRequest?>(null)
    val currentRequest = _currentRequest.asStateFlow()

    private var currentStepIndex = 0

    /** Whether we are currently waiting for a step to be delivered (cooldown active) */
    @Volatile var stepInFlight = false
        private set

    fun startSession(request: UssdRequest) {
        _currentRequest.value = request
        currentStepIndex = 0
        stepInFlight = false
    }

    /**
     * Returns the current pending step WITHOUT advancing the index.
     * Returns null if all steps are exhausted (final response state).
     */
    fun peekNextStep(): String? {
        val req = _currentRequest.value ?: return null
        val steps = req.steps ?: return null
        return if (currentStepIndex < steps.size) steps[currentStepIndex] else null
    }

    /**
     * Call this AFTER the step has been physically entered into the UI.
     * Advances to the next step and releases the in-flight lock.
     */
    fun confirmStepDelivered() {
        currentStepIndex++
        stepInFlight = false
    }

    /**
     * Marks the current step as being delivered (prevents re-entry on duplicate events).
     */
    fun markStepInFlight() {
        stepInFlight = true
    }

    fun hasMoreSteps(): Boolean {
        val req = _currentRequest.value ?: return false
        val steps = req.steps ?: return false
        return currentStepIndex < steps.size
    }

    fun clearSession() {
        _currentRequest.value = null
        currentStepIndex = 0
        stepInFlight = false
    }
}
