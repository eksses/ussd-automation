package com.iot.simmanager.accessibility

import com.iot.simmanager.data.remote.models.UssdRequest
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import javax.inject.Inject
import javax.inject.Singleton

@Singleton
class AccessibilityStateManager @Inject constructor() {
    private val _currentRequest = MutableStateFlow<UssdRequest?>(null)
    val currentRequest = _currentRequest.asStateFlow()

    private var currentStepIndex = 0

    fun startSession(request: UssdRequest) {
        _currentRequest.value = request
        currentStepIndex = 0
    }

    fun getNextStep(): String? {
        val req = _currentRequest.value ?: return null
        val steps = req.steps ?: return null
        if (currentStepIndex < steps.size) {
            val step = steps[currentStepIndex]
            currentStepIndex++
            return step
        }
        return null
    }

    fun clearSession() {
        _currentRequest.value = null
        currentStepIndex = 0
    }
}
