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
import com.iot.simmanager.utils.AppLogger

/**
 * Transparent trampoline for unattended 24/7 server handsets:
 * 1. Turns screen ON and shows over lockscreen.
 * 2. Dismisses swipe/non-secure keyguard (`requestDismissKeyguard`) where OS allows.
 * 3. Navigates cleanly to the Home screen before dialing multi-layer USSD.
 * 4. Fires `ACTION_CALL` with explicit dual-SIM slot routing, then finishes silently.
 *
 * Note: Android security blocks non-root apps from bypassing a PIN/pattern/biometric lock.
 * Set Screen Lock = None or Swipe for zero-human operation.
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
        val wakeAndHome = intent?.getBooleanExtra(EXTRA_WAKE_AND_HOME, true) ?: true
        val ussdCode = intent?.getStringExtra(EXTRA_USSD_CODE).orEmpty().trim()
        val simSlot = intent?.getIntExtra(EXTRA_SIM_SLOT, -1) ?: -1

        val km = getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
        val locked = km?.isKeyguardLocked == true

        val proceed: () -> Unit = {
            if (wakeAndHome) {
                navigateHome()
            }
            if (ussdCode.isEmpty()) {
                finishQuietly()
            } else {
                val delayMs = if (wakeAndHome) 380L else 60L
                handler.postDelayed({
                    dialUssd(ussdCode, simSlot)
                    finishQuietly()
                }, delayMs)
            }
        }

        if (locked && km != null && !km.isDeviceSecure) {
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

    private fun dialUssd(ussdCode: String, simSlot: Int) {
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CALL_PHONE) != PackageManager.PERMISSION_GRANTED) {
            return
        }
        try {
            val uri = Uri.parse("tel:${Uri.encode(ussdCode)}")
            val handle = if (simSlot >= 0) resolvePhoneAccountHandle(simSlot) else null

            // Prefer official TelecomManager.placeCall() for reliable dual-SIM & Android 10+ BAL behavior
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
                if (placed) return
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
        } catch (e: Exception) {
            AppLogger.e("UssdDialer", "Failed to dial $ussdCode", e)
        }
    }

    private fun finishQuietly() {
        if (!isFinishing) finish()
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            @Suppress("DEPRECATION")
            overridePendingTransition(0, 0)
        }
    }

    private fun resolvePhoneAccountHandle(simSlot: Int): PhoneAccountHandle? {
        val hasPhoneState = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.READ_PHONE_STATE
        ) == PackageManager.PERMISSION_GRANTED
        if (!hasPhoneState) return null

        return try {
            val telecom = getSystemService(Context.TELECOM_SERVICE) as? TelecomManager ?: return null
            @Suppress("MissingPermission")
            val accounts = telecom.callCapablePhoneAccounts.orEmpty()
            if (accounts.isEmpty()) return null

            val subMgr = getSystemService(Context.TELEPHONY_SUBSCRIPTION_SERVICE) as? SubscriptionManager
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

    override fun onDestroy() {
        handler.removeCallbacksAndMessages(null)
        super.onDestroy()
    }

    companion object {
        const val EXTRA_USSD_CODE = "extra_ussd_code"
        const val EXTRA_SIM_SLOT = "extra_sim_slot"
        const val EXTRA_WAKE_AND_HOME = "extra_wake_and_home"
    }
}
