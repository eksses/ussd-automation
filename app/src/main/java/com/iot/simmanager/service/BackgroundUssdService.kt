package com.iot.simmanager.service

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.provider.Settings
import androidx.core.app.ActivityCompat
import androidx.core.app.NotificationCompat
import com.google.gson.Gson
import com.iot.simmanager.accessibility.UssdAccessibilityService
import com.iot.simmanager.data.local.SettingsManager
import com.iot.simmanager.data.remote.WebSocketClient
import com.iot.simmanager.data.remote.models.UssdRequest
import com.iot.simmanager.domain.repository.UssdRepository
import com.iot.simmanager.ussd.TelephonyUssdExecutor
import com.iot.simmanager.utils.AppLogger
import dagger.hilt.android.AndroidEntryPoint
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import javax.inject.Inject

@AndroidEntryPoint
class BackgroundUssdService : Service() {

    @Inject lateinit var webSocketClient: WebSocketClient
    @Inject lateinit var settingsManager: SettingsManager
    @Inject lateinit var ussdRepository: UssdRepository
    @Inject lateinit var telephonyExecutor: TelephonyUssdExecutor
    @Inject lateinit var accessibilityStateManager: com.iot.simmanager.accessibility.AccessibilityStateManager
    @Inject lateinit var logger: AppLogger
    @Inject lateinit var gson: Gson

    private val job = SupervisorJob()
    private val scope = CoroutineScope(Dispatchers.IO + job)
    private var wakeLock: PowerManager.WakeLock? = null

    override fun onCreate() {
        super.onCreate()
        val powerManager = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = powerManager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "IotSimManager::FullWakelock")
        wakeLock?.acquire()
        startForeground(1, createNotification())
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        scope.launch {
            val enabled = settingsManager.serviceEnabledFlow.first()
            if (!enabled) { stopSelf(); return@launch }

            val url = settingsManager.backendUrlFlow.first()
            val token = settingsManager.authTokenFlow.first()

            webSocketClient.connect(url, token)
            delay(1500)
            pushSimInfoToServer()

            webSocketClient.requestsFlow.collect { request ->
                val tok = settingsManager.authTokenFlow.first()
                logger.d("Service", "▶ ${request.executionId}: ${request.ussdCode} sim=${request.simSlot}")
                executeWithFallbackChain(request, tok)
            }
        }
        return START_STICKY
    }

    /**
     * ═══════════════════════════════════════════════════════
     *  3-TIER FALLBACK EXECUTION CHAIN
     * ═══════════════════════════════════════════════════════
     *
     * TIER 1 — Silent TelephonyManager API (no UI, instant response)
     *   ✓ Works on most unlocked devices
     *   ✗ Blocked by many carriers (returns code -1, 2, 3)
     *
     * TIER 2 — Visible dialer via Intent.ACTION_CALL + Accessibility capture
     *   ✓ Works on all devices with A11y enabled
     *   ✓ User sees the dialer open on screen
     *   Has a 30-second watchdog timeout
     *
     * TIER 3 — Force screen-scan (forceCaptureFallback)
     *   ✓ Runs after Tier 2 timeout
     *   ✓ Proactively reads ALL open windows for USSD text
     *   ✓ Reports timeout with details if nothing found
     */
    private fun executeWithFallbackChain(request: UssdRequest, token: String) {
        scope.launch(Dispatchers.Main) {
            // ─────────────────────────────────────────
            // TIER 1: Silent TelephonyManager
            // ─────────────────────────────────────────
            var tier1Succeeded = false

            telephonyExecutor.execute(request) { status, text ->
                if (status == "success") {
                    tier1Succeeded = true
                    logger.d("Service", "✅ TIER 1 success: $text")
                    scope.launch {
                        ussdRepository.saveAndSendResult(request.executionId, "success", "[Silent API] $text", token)
                    }
                } else {
                    logger.e("Service", "⚠️ TIER 1 failed ($status): $text")
                    scope.launch {
                        ussdRepository.saveAndSendResult(
                            request.executionId, "info",
                            "TIER 1 (silent API) failed: $text — Escalating to visible dialer...", token
                        )
                    }
                }
            }

            if (tier1Succeeded) return@launch

            // ─────────────────────────────────────────
            // TIER 2: Visible dialer + Accessibility capture
            // ─────────────────────────────────────────
            delay(500) // let tier 1 callbacks settle

            if (ActivityCompat.checkSelfPermission(this@BackgroundUssdService, Manifest.permission.CALL_PHONE)
                != PackageManager.PERMISSION_GRANTED) {
                val msg = "Cannot escalate to Tier 2 — CALL_PHONE permission denied"
                logger.e("Service", msg)
                scope.launch { ussdRepository.saveAndSendResult(request.executionId, "error", msg, token) }
                return@launch
            }

            val a11yEnabled = isAccessibilityServiceEnabled()
            if (!a11yEnabled) {
                val msg = "⚠️ Accessibility Service NOT enabled — dialer will open but response may not be captured. " +
                        "Enable 'IoT USSD Scraper' in Settings → Accessibility."
                logger.e("Service", msg)
                scope.launch { ussdRepository.saveAndSendResult(request.executionId, "warning", msg, token) }
            }

            // Register session so accessibility service knows which request this is
            accessibilityStateManager.startSession(request)

            // Fire the dialer — MUST use Uri.fromParts to preserve # in USSD codes
            val ussdUri = Uri.fromParts("tel", request.ussdCode, null)
            val callIntent = Intent(Intent.ACTION_CALL, ussdUri).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }

            logger.d("Service", "TIER 2: Firing visible dialer → $ussdUri")

            try {
                startActivity(callIntent)
            } catch (e: Exception) {
                val msg = "TIER 2 dialer launch failed: ${e.message}"
                logger.e("Service", msg)
                scope.launch { ussdRepository.saveAndSendResult(request.executionId, "error", msg, token) }
                return@launch
            }

            // ─────────────────────────────────────────
            // TIER 3: Timeout watchdog + force-capture
            // ─────────────────────────────────────────
            // Wait up to 30 seconds for the Accessibility Service to capture a response.
            // If still pending after that → force-scan all open windows.
            scope.launch {
                delay(30_000L)

                // Check if the session is still active (not yet resolved by A11y)
                if (accessibilityStateManager.currentRequest.value?.executionId == request.executionId) {
                    logger.d("Service", "⏱ TIER 3: Timeout — force-scanning windows for ${request.executionId}")
                    scope.launch {
                        ussdRepository.saveAndSendResult(
                            request.executionId, "info",
                            "TIER 2 timeout after 30s — running Tier 3 force-scan...", token
                        )
                    }

                    // Ask accessibility service to proactively scan all open windows
                    val a11yService = UssdAccessibilityService.instance
                    if (a11yService != null) {
                        withContext(Dispatchers.Main) {
                            a11yService.forceCaptureFallback(request.executionId, token)
                        }
                    } else {
                        // Accessibility Service not alive — report final timeout
                        ussdRepository.saveAndSendResult(
                            request.executionId, "timeout",
                            "All 3 tiers failed. Accessibility Service is not running. " +
                                    "The USSD code ${request.ussdCode} was dialed but the response could not be captured. " +
                                    "Check the device screen manually.", token
                        )
                        accessibilityStateManager.clearSession()
                    }
                }
            }
        }
    }

    private fun isAccessibilityServiceEnabled(): Boolean {
        val enabled = Settings.Secure.getString(
            contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES
        ) ?: return false
        return enabled.contains(packageName, ignoreCase = true)
    }

    private fun pushSimInfoToServer() {
        if (ActivityCompat.checkSelfPermission(this, Manifest.permission.READ_PHONE_STATE)
            != PackageManager.PERMISSION_GRANTED) return
        try {
            val sims = mutableListOf<Map<String, Any>>()
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP_MR1) {
                val subManager = getSystemService(Context.TELEPHONY_SUBSCRIPTION_SERVICE)
                        as android.telephony.SubscriptionManager
                subManager.activeSubscriptionInfoList?.forEach { sub ->
                    sims.add(mapOf(
                        "slot" to sub.simSlotIndex,
                        "carrier" to (sub.carrierName?.toString() ?: "Unknown"),
                        "number" to (sub.number ?: "")
                    ))
                }
            }
            webSocketClient.sendPayload(gson.toJson(mapOf("type" to "DEVICE_INFO", "sims" to sims)))
            logger.d("Service", "SIM info pushed: $sims")
        } catch (e: Exception) {
            logger.e("Service", "Failed to push SIM info", e)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        super.onDestroy()
        job.cancel()
        webSocketClient.disconnect()
        if (wakeLock?.isHeld == true) wakeLock?.release()
    }

    private fun createNotification(): Notification {
        val channelId = "ussd_bg_channel"
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(channelId, "USSD Service", NotificationManager.IMPORTANCE_HIGH)
            channel.setShowBadge(true)
            (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).createNotificationChannel(channel)
        }
        return NotificationCompat.Builder(this, channelId)
            .setContentTitle("IoT SIM Manager Active")
            .setContentText("Listening for USSD commands...")
            .setSmallIcon(android.R.drawable.sym_def_app_icon)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setOngoing(true)
            .build()
    }
}
