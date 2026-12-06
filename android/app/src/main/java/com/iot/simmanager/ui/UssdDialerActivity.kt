package com.iot.simmanager.ui

import android.Manifest
import android.app.Activity
import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.telecom.PhoneAccountHandle
import android.telecom.TelecomManager
import android.telephony.SubscriptionManager
import android.view.WindowManager
import androidx.core.content.ContextCompat
import com.iot.simmanager.accessibility.AccessibilityStateManager
import com.iot.simmanager.data.remote.models.UssdExecutionResult
import com.iot.simmanager.utils.AppLogger
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Transparent trampoline for Smart Mode unattended USSD:
 * 1. Turns screen ON and displays above lockscreen.
 * 2. Dismisses swipe/non-secure keyguard (`requestDismissKeyguard`) with a watchdog timeout
 *    so a silent OEM callback never stalls execution.
 * 3. Supports `EXTRA_WAKE_ONLY` for pre-flight awake/unlock verification BEFORE dialing.
 * 4. Fires `TelecomManager.placeCall()` (with `ACTION_CALL` fallback), propagates errors
 *    immediately to `AccessibilityStateManager`, and signals `markDialDispatched()`.
 */
class UssdDialerActivity : Activity() {

    private val handler = Handler(Looper.getMainLooper())

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
        }
        @Suppress("DEPRECATION")
        window.addFlags(
            WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
                WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON or
                WindowManager.LayoutParams.FLAG_DISMISS_KEYGUARD or
                WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
        )

        handleLaunchIntent(intent)
    }

    override fun onNewIntent(intent: Intent?) {
        super.onNewIntent(intent)
        setIntent(intent)
        handler.removeCallbacksAndMessages(null)
        handleLaunchIntent(intent)
    }

    private fun handleLaunchIntent(intent: Intent?) {
        val wakeOnly = intent?.getBooleanExtra(EXTRA_WAKE_ONLY, false) ?: false
        val wakeAndHome = intent?.getBooleanExtra(EXTRA_WAKE_AND_HOME, true) ?: true
        val ussdCode = intent?.getStringExtra(EXTRA_USSD_CODE).orEmpty().trim()
        val executionId = intent?.getStringExtra(EXTRA_EXECUTION_ID).orEmpty().trim()
        val simSlot = intent?.getIntExtra(EXTRA_SIM_SLOT, -1) ?: -1

        val km = getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
        val locked = km?.isKeyguardLocked == true
        val proceeded = AtomicBoolean(false)

        val proceed: () -> Unit = {
            if (proceeded.compareAndSet(false, true)) {
                if (wakeOnly || ussdCode.isEmpty()) {
                    if (wakeAndHome && !wakeOnly) {
                        navigateHome()
                    }
                    // Keep window alive briefly so screen-on & dismiss flags settle on slow OEM ROMs
                    handler.postDelayed({ finishQuietly() }, if (wakeOnly) 450L else 120L)
                } else {
                    if (wakeAndHome) {
                        navigateHome()
                    }
                    val delayMs = if (wakeAndHome) 320L else 60L
                    handler.postDelayed({
                        val err = dialUssd(ussdCode, simSlot)
                        if (err != null && executionId.isNotEmpty()) {
                            AccessibilityStateManager.completeSession(
                                executionId,
                                UssdExecutionResult.Failure(err, "error")
                            )
                        } else if (executionId.isNotEmpty()) {
                            AccessibilityStateManager.markDialDispatched(executionId)
                        }
                        finishQuietly()
                    }, delayMs)
                }
            }
        }

        if (locked && km != null && !km.isDeviceSecure) {
            // Watchdog in case OEM never invokes KeyguardDismissCallback
            handler.postDelayed({ proceed() }, 2_200L)
            runCatching {
                km.requestDismissKeyguard(this, object : KeyguardManager.KeyguardDismissCallback() {
                    override fun onDismissSucceeded() { proceed() }
                    override fun onDismissCancelled() { proceed() }
                    override fun onDismissError() { proceed() }
                })
            }.onFailure { proceed() }
        } else {
            proceed()
        }
    }

    private fun navigateHome() {
        val a11y = AccessibilityStateManager.getService()
        if (a11y != null) {
            a11y.prepareHomeScreen()
        } else {
            runCatching {
                startActivity(
                    Intent(Intent.ACTION_MAIN).apply {
                        addCategory(Intent.CATEGORY_HOME)
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION)
                    }
                )
            }
        }
    }

    private fun dialUssd(ussdCode: String, simSlot: Int): String? {
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CALL_PHONE) != PackageManager.PERMISSION_GRANTED) {
            return "CALL_PHONE permission missing."
        }
        return try {
            val uri = Uri.parse("tel:${Uri.encode(ussdCode)}")
            val handle = if (simSlot >= 0) resolvePhoneAccountHandle(this, simSlot) else null

            // Prefer official TelecomManager.placeCall() for reliable dual-SIM & Android 10+ behavior
            val telecom = getSystemService(Context.TELECOM_SERVICE) as? TelecomManager
            if (telecom != null) {
                val extras = Bundle().apply {
                    if (handle != null) {
                        putParcelable(TelecomManager.EXTRA_PHONE_ACCOUNT_HANDLE, handle)
                    }
                    if (simSlot >= 0) {
                        putInt("com.android.phone.extra.slot", simSlot)
                        putInt("simSlot", simSlot)
                    }
                }
                val placed = runCatching {
                    @Suppress("MissingPermission")
                    telecom.placeCall(uri, extras)
                    true
                }.getOrDefault(false)
                if (placed) return null
            }

            val callIntent = Intent(Intent.ACTION_CALL, uri).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            if (handle != null) {
                callIntent.putExtra(TelecomManager.EXTRA_PHONE_ACCOUNT_HANDLE, handle)
            }
            if (simSlot >= 0) {
                callIntent.putExtra("com.android.phone.extra.slot", simSlot)
                callIntent.putExtra("simSlot", simSlot)
            }
            startActivity(callIntent)
            null
        } catch (e: Exception) {
            AppLogger.e("UssdDialer", "Failed to dial $ussdCode", e)
            "Failed to start USSD call: ${e.message ?: e.javaClass.simpleName}"
        }
    }

    private fun finishQuietly() {
        if (!isFinishing) finish()
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            @Suppress("DEPRECATION")
            overridePendingTransition(0, 0)
        }
    }

    override fun onDestroy() {
        handler.removeCallbacksAndMessages(null)
        super.onDestroy()
    }

    companion object {
        const val EXTRA_USSD_CODE = "extra_ussd_code"
        const val EXTRA_EXECUTION_ID = "extra_execution_id"
        const val EXTRA_SIM_SLOT = "extra_sim_slot"
        const val EXTRA_WAKE_AND_HOME = "extra_wake_and_home"
        const val EXTRA_WAKE_ONLY = "extra_wake_only"

        fun resolvePhoneAccountHandle(context: Context, simSlot: Int): PhoneAccountHandle? {
            val hasPhoneState = ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.READ_PHONE_STATE
            ) == PackageManager.PERMISSION_GRANTED
            if (!hasPhoneState) return null

            return try {
                val telecom = context.getSystemService(Context.TELECOM_SERVICE) as? TelecomManager ?: return null
                @Suppress("MissingPermission")
                val accounts = telecom.callCapablePhoneAccounts.orEmpty()
                if (accounts.isEmpty()) return null

                val subMgr = context.getSystemService(Context.TELEPHONY_SUBSCRIPTION_SERVICE) as? SubscriptionManager
                @Suppress("MissingPermission")
                val subInfo = subMgr?.activeSubscriptionInfoList?.firstOrNull { it.simSlotIndex == simSlot }

                if (subInfo != null) {
                    val subIdStr = subInfo.subscriptionId.toString()
                    val iccId = subInfo.iccId.orEmpty()
                    accounts.firstOrNull { handle ->
                        val id = handle.id.orEmpty()
                        id == subIdStr || (iccId.isNotEmpty() && id.contains(iccId, ignoreCase = true))
                    } ?: accounts.getOrNull(simSlot)
                } else {
                    accounts.getOrNull(simSlot)
                }
            } catch (_: Exception) {
                null
            }
        }
    }
}
