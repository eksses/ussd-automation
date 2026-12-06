package com.iot.simmanager.accessibility

import android.content.ComponentName
import android.content.Context
import android.provider.Settings
import com.iot.simmanager.data.remote.models.UssdExecutionResult
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.lang.ref.WeakReference
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

data class ActiveUssdSession(
    val executionId: String,
    val ussdCode: String,
    val steps: List<String>,
    val simSlot: Int? = null,
    val dismissAfterUssd: Boolean = true,
    val gracePeriodMs: Long,
    val stepCooldownMs: Long,
    val stepInputDelayMs: Long,
    val settlingDelayMs: Long,
    val perStepTimeoutMs: Long = 22_000L,
    val sensitiveIndices: Set<Int> = emptySet(),
    val startedAtMs: Long = System.currentTimeMillis(),
    val stepIndex: AtomicInteger = AtomicInteger(0),
    val dialDispatched: AtomicBoolean = AtomicBoolean(false),
    val isCancelled: AtomicBoolean = AtomicBoolean(false),
    val lastProgressAtMs: AtomicLong = AtomicLong(System.currentTimeMillis()),
    val completion: CompletableDeferred<UssdExecutionResult> = CompletableDeferred(),
    val onStepProgress: ((String) -> Unit)? = null
)

object AccessibilityStateManager {
    private val _isServiceBound = MutableStateFlow(false)
    val isServiceBound: StateFlow<Boolean> = _isServiceBound.asStateFlow()

    @Volatile
    private var serviceRef: WeakReference<UssdAccessibilityService>? = null

    @Volatile
    var activeSession: ActiveUssdSession? = null
        private set

    fun attachService(service: UssdAccessibilityService?) {
        serviceRef = if (service != null) WeakReference(service) else null
        _isServiceBound.value = service != null
    }

    fun getService(): UssdAccessibilityService? = serviceRef?.get()

    fun setServiceBound(bound: Boolean) {
        _isServiceBound.value = bound
        if (!bound) serviceRef = null
    }

    fun isAccessibilityEnabledInSettings(context: Context): Boolean {
        val expected = ComponentName(context, UssdAccessibilityService::class.java).flattenToString()
        val enabledServices = Settings.Secure.getString(
            context.contentResolver,
            Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES
        ).orEmpty()
        return enabledServices
            .split(':')
            .any {
                it.equals(expected, ignoreCase = true) ||
                    it.endsWith("/.accessibility.UssdAccessibilityService", ignoreCase = true)
            }
    }

    fun beginSession(session: ActiveUssdSession) {
        val prev = activeSession
        if (prev != null && !prev.completion.isCompleted) {
            prev.isCancelled.set(true)
            prev.completion.complete(
                UssdExecutionResult.Failure("Superseded by a newer USSD session", "failed")
            )
        }
        activeSession = session
        getService()?.startSessionWatcher(session)
    }

    fun markDialDispatched(executionId: String) {
        val current = activeSession ?: return
        if (current.executionId == executionId) {
            current.dialDispatched.set(true)
            current.lastProgressAtMs.set(System.currentTimeMillis())
        }
    }

    fun completeSession(executionId: String, result: UssdExecutionResult) {
        val current = activeSession ?: return
        if (current.executionId == executionId) {
            current.completion.complete(result)
            activeSession = null
            getService()?.stopSessionWatcher()
        }
    }

    fun cancelActiveSession(reason: String = "Force-closed by operator"): String? {
        val current = activeSession ?: return null
        current.isCancelled.set(true)
        current.completion.complete(UssdExecutionResult.Failure(reason, "cancelled"))
        activeSession = null
        getService()?.let { svc ->
            svc.stopSessionWatcher()
            svc.forceDismissUssdDialogAsync()
        }
        return current.executionId
    }

    fun clearSession(executionId: String) {
        val current = activeSession ?: return
        if (current.executionId == executionId) {
            activeSession = null
            getService()?.stopSessionWatcher()
        }
    }
}
