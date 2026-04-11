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
import com.iot.simmanager.data.remote.models.UssdResponse
import com.iot.simmanager.domain.repository.UssdRepository
import com.iot.simmanager.ui.UssdDialerActivity
import com.iot.simmanager.ussd.TelephonyUssdExecutor
import com.iot.simmanager.utils.AppLogger
import dagger.hilt.android.AndroidEntryPoint
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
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

    // Exception handler that sends crashes TO the server instead of silently dropping them
    private val exceptionHandler = CoroutineExceptionHandler { _, throwable ->
        logger.e("Service", "💥 Coroutine crash: ${throwable.message}")
        webSocketClient.sendPayload(gson.toJson(mapOf(
            "type" to "SERVICE_ERROR",
            "error" to throwable.message,
            "trace" to throwable.stackTraceToString().take(500)
        )))
    }

    private val job = SupervisorJob()
    private val scope = CoroutineScope(Dispatchers.IO + job + exceptionHandler)

    /**
     * Ensures only ONE USSD executes at a time.
     * Concurrent executions caused interleaved dialers which produced ghost step inputs.
     * New requests queue up here and run sequentially.
     */
    private val ussdMutex = Mutex()
    private var cpuWakeLock: PowerManager.WakeLock? = null
    private var screenWakeLock: PowerManager.WakeLock? = null

    /** Tracks the main collection loop job — prevents duplicate loops on repeated onStartCommand calls */
    private var serviceJob: Job? = null

    override fun onCreate() {
        super.onCreate()
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager

        // PARTIAL_WAKE_LOCK — keeps CPU running when screen is off
        cpuWakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "IotSimManager::CpuWakeLock")
        cpuWakeLock?.acquire()

        // SCREEN_BRIGHT_WAKE_LOCK — keeps screen ON and bright permanently
        // Deprecated API-wise but still functional on all Android versions we target
        @Suppress("DEPRECATION")
        screenWakeLock = pm.newWakeLock(
            PowerManager.SCREEN_BRIGHT_WAKE_LOCK or PowerManager.ACQUIRE_CAUSES_WAKEUP,
            "IotSimManager::ScreenWakeLock"
        )
        screenWakeLock?.acquire()

        startForeground(1, buildNotification())
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // CRITICAL: Guard against duplicate calls.
        // Android calls onStartCommand every time startForegroundService() is called.
        // Without this guard, each call launches another requestsFlow.collect{} loop,
        // causing every incoming USSD request to be processed N times simultaneously.
        if (serviceJob?.isActive == true) {
            logger.d("Service", "onStartCommand called but service already running — ignoring duplicate")
            return START_STICKY
        }

        serviceJob = scope.launch {
            val enabled = settingsManager.serviceEnabledFlow.first()
            if (!enabled) { stopSelf(); return@launch }

            val url  = settingsManager.backendUrlFlow.first()
            val token = settingsManager.authTokenFlow.first()

            logger.d("Service", "Connecting to $url")
            webSocketClient.connect(url, token)
            delay(2000) // Wait for socket handshake + connectionState to flip
            pushSimInfoToServer()

            // ── Log forwarding: mirror phone console to backend dashboard ──
            // AppLogger.onNewLog fires for every new entry. sendRaw avoids circular logging.
            logger.onNewLog = { entry ->
                webSocketClient.sendRaw(
                    gson.toJson(mapOf("type" to "DEVICE_LOG", "device" to "android", "message" to entry))
                )
            }

            // Send heartbeat immediately so we confirm outbound pipe works
            sendDirect("heartbeat", "Service started. WS connected=${webSocketClient.connectionState.value}. Watch for USSD requests...")

            // Start periodic heartbeat every 30s
            scope.launch {
                while (isActive) {
                    delay(30_000)
                    sendDirect("heartbeat", "alive — connected=${webSocketClient.connectionState.value}")
                }
            }

            logger.d("Service", "Collecting from requestsFlow...")

            webSocketClient.requestsFlow.collect { request ->
                logger.d("Service", "▶ Collected request: ${request.executionId} | ${request.ussdCode}")

                // ACK immediately so we know the request was received and outbound pipe works
                sendDirect("info", "✅ Request received: ${request.ussdCode} sim=${request.simSlot}", request.executionId)

                val tok = settingsManager.authTokenFlow.first()
                scope.launch(exceptionHandler) {
                    ussdMutex.withLock {
                        runFallbackChain(request, tok)
                    }
                }
            }
        }
        return START_STICKY
    }

    // ═══════════════════════════════════════════════════════════════
    //  3-TIER FALLBACK CHAIN
    // ═══════════════════════════════════════════════════════════════
    private suspend fun runFallbackChain(request: UssdRequest, token: String) {
        // ── TIER 1: Silent TelephonyManager ──────────────────────────
        send(request.executionId, "info", "TIER 1: Trying silent TelephonyManager...", token)

        val tier1 = CompletableDeferred<Pair<String, String>>()
        withContext(Dispatchers.Main) {
            try {
                telephonyExecutor.execute(request) { status, text ->
                    tier1.complete(Pair(status, text))
                }
            } catch (e: Exception) {
                tier1.complete(Pair("error", "Tier 1 threw: ${e.message}"))
            }
        }

        val (s1, t1) = withTimeoutOrNull(request.timeout ?: settingsManager.tier1TimeoutMsFlow.first()) { tier1.await() }
            ?: Pair("timeout", "No callback in time")

        logger.d("Service", "TIER 1 result: $s1 | $t1")

        if (s1 == "success") {
            send(request.executionId, "success", "[Silent API] $t1", token)
            return
        }

        send(request.executionId, "info", "TIER 1 failed ($s1: $t1) → cooling down 4s before Tier 2 (prevents session collision with carrier server)...", token)

        // ── CRITICAL: Session collision prevention ───────────────────────────────
        // Tier 1 (TelephonyManager.sendUssdRequest) may have opened a USSD session
        // on the carrier's server even if it returned code=-1 ("Menu response" error).
        // If we immediately dial *247# again via Tier 2, the carrier sees it as INPUT
        // to the still-open session, triggering "The entered menu number is incorrect."
        // 4 seconds is enough for bKash, Nagad, and most BD carrier sessions to expire.
        delay(4_000L)

        // ── TIER 2: Visible dialer via transparent trampoline ─────────
        if (ActivityCompat.checkSelfPermission(this@BackgroundUssdService, Manifest.permission.CALL_PHONE)
            != PackageManager.PERMISSION_GRANTED) {
            send(request.executionId, "error", "CALL_PHONE permission denied", token)
            return
        }

        if (!isAccessibilityEnabled()) {
            send(request.executionId, "warning",
                "Accessibility NOT enabled. Dialing but response capture needs 'IoT USSD Scraper' enabled in Settings → Accessibility.", token)
        }

        accessibilityStateManager.startSession(request)

        val trampoline = Intent(this, UssdDialerActivity::class.java).apply {
            putExtra(UssdDialerActivity.EXTRA_USSD_CODE, request.ussdCode)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        }

        try {
            withContext(Dispatchers.Main) { startActivity(trampoline) }
            val gracePeriod = request.gracePeriodMs ?: 3500L
            val cooldown    = request.stepCooldownMs ?: 2000L
            val tier2       = request.tier2TimeoutMs ?: 30_000L
            send(request.executionId, "info",
                "TIER 2: Dialer launched — Grace=${gracePeriod}ms | StepCooldown=${cooldown}ms | Tier2Timeout=${tier2}ms", token)

            // ── PROACTIVE SCAN: fires exactly when grace period expires ──────────
            // Catches the case where the USSD dialog arrived during grace and is
            // now static — no new accessibility events will fire for it otherwise.
            delay(gracePeriod + 200L)
            withContext(Dispatchers.Main) {
                UssdAccessibilityService.instance?.triggerManualScan()
            }

            // Wait for the remainder of the Tier 2 timeout
            val remaining = tier2 - gracePeriod - 200L
            if (remaining > 0) delay(remaining)
        } catch (e: Exception) {
            send(request.executionId, "error", "TIER 2 launch failed: ${e.message}", token)
            return
        }

        // ── TIER 3: Timeout watchdog + force screen scan ───────────────
        if (accessibilityStateManager.currentRequest.value?.executionId == request.executionId) {
            send(request.executionId, "info", "TIER 3: Timeout — running force screen scan...", token)
            val a11y = UssdAccessibilityService.instance
            withContext(Dispatchers.Main) {
                if (a11y != null) {
                    a11y.forceCaptureFallback(request.executionId, token)
                } else {
                    scope.launch {
                        send(request.executionId, "failed",
                            "All 3 tiers failed. Accessibility Service is not running. Enable 'IoT USSD Scraper' in Accessibility settings.", token)
                        accessibilityStateManager.clearSession()
                    }
                }
            }
        }

    }

    // ─── Sending helpers ─────────────────────────────────────────────────

    /** Send directly via WebSocket (no Room, no REST — just raw send for speed) */
    private fun sendDirect(status: String, message: String, executionId: String = "svc_${System.currentTimeMillis()}") {
        val json = gson.toJson(UssdResponse(executionId, status, message))
        val sent = webSocketClient.sendPayload(json)
        logger.d("Service", "sendDirect [$status] sent=$sent: $message")
    }

    /** Full send via repository (saves to Room + WebSocket + REST fallback) */
    private suspend fun send(executionId: String, status: String, text: String, token: String) {
        logger.d("Service", "send [$status] $executionId: $text")
        try {
            ussdRepository.saveAndSendResult(executionId, status, text, token)
        } catch (e: Exception) {
            logger.e("Service", "saveAndSendResult failed: ${e.message} — trying direct WS")
            sendDirect(status, text, executionId)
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
                val subMgr = getSystemService(Context.TELEPHONY_SUBSCRIPTION_SERVICE)
                        as android.telephony.SubscriptionManager
                subMgr.activeSubscriptionInfoList?.forEach { sub ->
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
            logger.e("Service", "SIM push failed: ${e.message}")
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        super.onDestroy()
        job.cancel()
        webSocketClient.disconnect()
        if (cpuWakeLock?.isHeld == true) cpuWakeLock?.release()
        if (screenWakeLock?.isHeld == true) screenWakeLock?.release()
    }

    private fun buildNotification(): Notification {
        val ch = "ussd_bg_channel"
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(ch, "USSD Service", NotificationManager.IMPORTANCE_HIGH)
            (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).createNotificationChannel(channel)
        }
        return NotificationCompat.Builder(this, ch)
            .setContentTitle("IoT SIM Manager Active")
            .setContentText("Listening for USSD commands...")
            .setSmallIcon(android.R.drawable.sym_def_app_icon)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setOngoing(true).build()
    }
}
