package com.iot.simmanager.ussd

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.Handler
import android.os.Looper
import android.telephony.SubscriptionManager
import android.telephony.TelephonyManager
import androidx.core.content.ContextCompat
import com.iot.simmanager.data.remote.models.UssdExecutionResult
import com.iot.simmanager.domain.executor.UssdExecutor
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import javax.inject.Inject
import javax.inject.Singleton
import kotlin.coroutines.resume

/**
 * Silent, zero-screen-wake single-shot USSD executor (Android 8+ TelephonyManager.sendUssdRequest)
 * with explicit dual-SIM slot routing.
 */
@Singleton
class TelephonyUssdExecutor @Inject constructor(
    @ApplicationContext private val context: Context
) : UssdExecutor {

    override suspend fun executeSingleShot(
        ussdCode: String,
        simSlot: Int?,
        timeoutMs: Long
    ): UssdExecutionResult {
        val hasCall = ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.CALL_PHONE
        ) == PackageManager.PERMISSION_GRANTED
        if (!hasCall) {
            return UssdExecutionResult.Failure("CALL_PHONE permission not granted", "error")
        }

        val baseTm = context.getSystemService(Context.TELEPHONY_SERVICE) as? TelephonyManager
            ?: return UssdExecutionResult.Failure("Telephony service unavailable", "error")

        val targetTm = resolveSimTelephonyManager(baseTm, simSlot)

        val result = withTimeoutOrNull(timeoutMs.coerceIn(3_000L, 120_000L)) {
            suspendCancellableCoroutine<UssdExecutionResult> { cont ->
                val callback = object : TelephonyManager.UssdResponseCallback() {
                    override fun onReceiveUssdResponse(
                        telephonyManager: TelephonyManager?,
                        request: String?,
                        response: CharSequence?
                    ) {
                        if (cont.isActive) {
                            cont.resume(UssdExecutionResult.Success(response?.toString().orEmpty()))
                        }
                    }

                    override fun onReceiveUssdResponseFailed(
                        telephonyManager: TelephonyManager?,
                        request: String?,
                        failureCode: Int
                    ) {
                        if (cont.isActive) {
                            val label = when (failureCode) {
                                TelephonyManager.USSD_RETURN_FAILURE -> "Carrier returned USSD failure"
                                TelephonyManager.USSD_ERROR_SERVICE_UNAVAIL -> "USSD service unavailable (code $failureCode)"
                                else -> "USSD request failed (code $failureCode)"
                            }
                            cont.resume(UssdExecutionResult.Failure(label, "failed"))
                        }
                    }
                }
                try {
                    @Suppress("MissingPermission")
                    targetTm.sendUssdRequest(ussdCode, callback, Handler(Looper.getMainLooper()))
                } catch (se: SecurityException) {
                    if (cont.isActive) {
                        cont.resume(UssdExecutionResult.Failure("Permission denied: ${se.message}", "error"))
                    }
                } catch (e: Exception) {
                    if (cont.isActive) {
                        cont.resume(UssdExecutionResult.Failure("Dial error: ${e.message}", "error"))
                    }
                }
            }
        }

        return result ?: UssdExecutionResult.Failure(
            "Timed out waiting for carrier response after ${timeoutMs / 1000}s",
            "timeout"
        )
    }

    private fun resolveSimTelephonyManager(base: TelephonyManager, simSlot: Int?): TelephonyManager {
        if (simSlot == null || simSlot < 0) return base
        val hasPhoneState = ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.READ_PHONE_STATE
        ) == PackageManager.PERMISSION_GRANTED
        if (!hasPhoneState) return base

        return try {
            val sm = context.getSystemService(Context.TELEPHONY_SUBSCRIPTION_SERVICE) as? SubscriptionManager
                ?: return base
            @Suppress("MissingPermission")
            val match = sm.activeSubscriptionInfoList
                ?.firstOrNull { it.simSlotIndex == simSlot }
            if (match != null) {
                base.createForSubscriptionId(match.subscriptionId)
            } else {
                base
            }
        } catch (_: Exception) {
            base
        }
    }
}
