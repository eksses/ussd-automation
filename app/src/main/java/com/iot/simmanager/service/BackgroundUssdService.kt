package com.iot.simmanager.service

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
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
import com.iot.simmanager.ui.UssdDialerActivity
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
        wakeLock = powerManager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "IotSimManager::WakeLock")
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
                logger.d("Service", "📨 Received: ${request.executionId} | ${request.ussdCode} | sim=${request.simSlot}")
                executeWithFallbackChain(request, tok)
            }
        }
        return START_STICKY
    }

    // ═══════════════════════════════════════════════════════════════════
    //  3-TIER EXECUTION CHAIN
    // ═══════════════════════════════════════════════════════════════════
    private fun executeWithFallbackChain(request: UssdRequest, token: String) {
        scope.launch {
            // ─── TIER 1: Silent TelephonyManager ──────────────────────
            logger.d("Service", "🔵 TIER 1: Silent TelephonyManager → ${request.ussdCode}")
            ussdRepository.saveAndSendResult(request.executionId, "info",
                "TIER 1: Attempting silent TelephonyManager API...", token)

            val tier1Result = CompletableDeferred<Pair<String, String>>()
            withContext(Dispatchers.Main) {
                telephonyExecutor.execute(request) { status, text ->
                    tier1Result.complete(Pair(status, text))
                }
            }

            // Wait up to 15 seconds for Tier 1 response
            val (status1, text1) = withTimeoutOrNull(15_000L) { tier1Result.await() }
                ?: Pair("timeout", "Silent API timed out after 15s")

            logger.d("Service", "TIER 1 result: $status1 | $text1")

            if (status1 == "success") {
                ussdRepository.saveAndSendResult(request.executionId, "success",
                    "[TIER 1 Silent] $text1", token)
                return@launch
            }

            // Report Tier 1 failure
            ussdRepository.saveAndSendResult(request.executionId, "info",
                "TIER 1 failed ($status1: $text1) → escalating to TIER 2 visible dialer...", token)

            // ─── TIER 2: Visible dialer via transparent trampoline ─────
            logger.d("Service", "🟡 TIER 2: Firing visible dialer via trampoline → ${request.ussdCode}")

            if (ActivityCompat.checkSelfPermission(this@BackgroundUssdService, Manifest.permission.CALL_PHONE)
                != PackageManager.PERMISSION_GRANTED) {
                val msg = "CALL_PHONE permission denied — cannot dial"
                ussdRepository.saveAndSendResult(request.executionId, "error", msg, token)
                return@launch
            }

            if (!isAccessibilityEnabled()) {
                ussdRepository.saveAndSendResult(request.executionId, "warning",
                    "⚠️ Accessibility NOT enabled — dialer will open but response capture needs 'IoT USSD Scraper' in Settings → Accessibility", token)
            }

            // Register session BEFORE dialing
            accessibilityStateManager.startSession(request)

            // Launch transparent trampoline activity (bypasses Android 10+ background restriction)
            val trampolineIntent = Intent(this@BackgroundUssdService, UssdDialerActivity::class.java).apply {
                putExtra(UssdDialerActivity.EXTRA_USSD_CODE, request.ussdCode)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            }

            withContext(Dispatchers.Main) {
                try {
                    startActivity(trampolineIntent)
                    logger.d("Service", "Trampoline launched for ${request.ussdCode}")
                } catch (e: Exception) {
                    logger.e("Service", "Trampoline failed: ${e.message}")
                    scope.launch {
                        ussdRepository.saveAndSendResult(request.executionId, "error",
                            "TIER 2 trampoline launch failed: ${e.message}", token)
                    }
                    return@withContext
                }
            }

            ussdRepository.saveAndSendResult(request.executionId, "info",
                "TIER 2: Dialer launched. Waiting up to 30s for Accessibility Service to capture response...", token)

            // ─── TIER 3: Timeout → force-scan ─────────────────────────
            delay(30_000L)

            if (accessibilityStateManager.currentRequest.value?.executionId == request.executionId) {
                logger.d("Service", "🔴 TIER 3: 30s timeout — force-scanning screen")
                ussdRepository.saveAndSendResult(request.executionId, "info",
                    "TIER 3: 30s elapsed with no Accessibility capture — running force screen scan...", token)

                val a11y = UssdAccessibilityService.instance
                withContext(Dispatchers.Main) {
                    if (a11y != null) {
                        a11y.forceCaptureFallback(request.executionId, token)
                    } else {
                        scope.launch {
                            ussdRepository.saveAndSendResult(request.executionId, "failed",
                                "All 3 tiers failed. Accessibility Service is not running. " +
                                "Enable 'IoT USSD Scraper' in Settings → Accessibility.", token)
                            accessibilityStateManager.clearSession()
                        }
                    }
                }
            }
        }
    }

    private fun isAccessibilityEnabled(): Boolean {
        val services = Settings.Secure.getString(
            contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES) ?: return false
        return services.contains(packageName, ignoreCase = true)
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
            logger.e("Service", "Failed to push SIM info: ${e.message}")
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
            val ch = NotificationChannel(channelId, "USSD Service", NotificationManager.IMPORTANCE_HIGH)
            ch.setShowBadge(true)
            (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).createNotificationChannel(ch)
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
