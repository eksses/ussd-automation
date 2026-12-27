package com.iot.simmanager.service

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.os.PowerManager
import android.provider.Telephony
import android.telecom.TelecomManager
import android.telephony.SubscriptionManager
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import com.iot.simmanager.accessibility.AccessibilityStateManager
import com.iot.simmanager.accessibility.ActiveUssdSession
import com.iot.simmanager.data.local.GatewayConfig
import com.iot.simmanager.data.local.SettingsManager
import com.iot.simmanager.data.remote.GatewayHttpException
import com.iot.simmanager.data.remote.GatewayUrlResolver
import com.iot.simmanager.data.remote.HttpGatewayClient
import com.iot.simmanager.data.remote.WebSocketClient
import com.iot.simmanager.data.remote.models.RemoteDeviceConfig
import com.iot.simmanager.data.remote.models.SmsItemDto
import com.iot.simmanager.data.remote.models.UssdExecutionResult
import com.iot.simmanager.data.remote.models.UssdRequest
import com.iot.simmanager.domain.executor.UssdExecutor
import com.iot.simmanager.domain.repository.UssdRepository
import com.iot.simmanager.ui.MainActivity
import com.iot.simmanager.ui.UssdDialerActivity
import com.iot.simmanager.utils.AppLogger
import com.iot.simmanager.utils.DeviceTelemetry
import dagger.hilt.android.AndroidEntryPoint
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.util.Collections
import java.util.LinkedHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import javax.inject.Inject

/**
 * Unattended 24/7 EPA Gateway Foreground Service (v2.1).
 * - Ultra-minimal silent notification (`IMPORTANCE_MIN`, no status bar icon, single line).
 * - Multi-layer USSD reliability: wakes screen, dismisses swipe keyguard, clears shade,
 *   returns to Home screen before dialing, dismisses final dialog & returns Home after.
 * - Optional dim keep-awake while charging (`keepAwakeOnCharge`, remote-configurable).
 * - Duplicate `execution_id` LRU guard (500 entries) so money transfers never double-fire.
 * - `expires_at` stale-command guard & bounded queue cap (20) against spam/reconnect bursts.
 * - Inter-command carrier cooldown (`interCommandDelayMs`) for back-to-back USSD calls.
 * - Remote configuration & remote actions via WebSocket AND HTTP heartbeat piggyback.
 * - Instant reconnect via `ConnectivityManager.NetworkCallback`.
 */
data class ConnectionDiagnostics(
    val state: String = "stopped", // stopped | connecting | online | paused | auth_error | error | reconnecting
    val targetUrl: String = "",
    val transport: String = "offline",
    val lastEndpoint: String = "",
    val lastHttpCode: Int? = null,
    val lastLatencyMs: Long? = null,
    val lastSuccessAtMs: Long? = null,
    val lastAttemptAtMs: Long? = null,
    val lastError: String? = null,
    val attemptCount: Int = 0,
    val consecutiveErrors: Int = 0,
    val tokenConfigured: Boolean = false,
    val nextRetryAtMs: Long? = null
)

data class ActiveUssdUiState(
    val executionId: String = "",
    val ussdCode: String = "",
    val phase: String = "",
    val totalSteps: Int = 0,
    val startedAtMs: Long = 0L,
    val isRunning: Boolean = false,
    val queuedCount: Int = 0,
    val queuedCodes: List<String> = emptyList()
)

data class SmsSyncUiState(
    val syncing: Boolean = false,
    val syncedCount: Int = 0,
    val totalCount: Int = 0,
    val lastMessage: String? = null,
    val lastSyncedAtMs: Long? = null
)

@AndroidEntryPoint
class BackgroundUssdService : Service() {

    @Inject lateinit var settingsManager: SettingsManager
    @Inject lateinit var wsClient: WebSocketClient
    @Inject lateinit var httpClient: HttpGatewayClient
    @Inject lateinit var repository: UssdRepository
    @Inject lateinit var telephonyExecutor: UssdExecutor

    private val tag = "GatewayService"
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val queueLock = Any()
    private val pendingQueue = ArrayDeque<UssdRequest>()
    private val queueSignal = Channel<Unit>(capacity = Channel.CONFLATED)
    private val queuedCount = AtomicInteger(0)
    private val smsFullSyncRunning = AtomicBoolean(false)

    @Volatile private var currentExecId: String? = null
    @Volatile private var currentExecCode: String = ""
    @Volatile private var currentExecSteps: Int = 0
    @Volatile private var currentExecStartedAt: Long = 0L
    @Volatile private var currentExecPhase: String = ""
    @Volatile private var currentExecJob: Job? = null

    // Bounded LRU of already-seen execution_ids (prevents double-execution on retry/reconnect)
    private val seenExecutionIds = Collections.synchronizedMap(
        object : LinkedHashMap<String, Long>(512, 0.75f, true) {
            override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Long>?): Boolean =
                size > 500
        }
    )

    private var transportJob: Job? = null
    private var heartbeatJob: Job? = null
    private var workerJob: Job? = null
    private var wsCollectJob: Job? = null
    private var wsConfigJob: Job? = null
    private var wsActionJob: Job? = null
    private var chargeWakeLock: PowerManager.WakeLock? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    @Volatile private var lastActivityAtMs: Long = System.currentTimeMillis()
    @Volatile private var lastCommandFinishedAtMs: Long = 0L

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        createMinimalNotificationChannel()
        startForegroundCompat(buildMinimalNotification("EPA · Starting"))
        _isServiceRunning.value = true
        _statusText.value = "Starting"
        registerNetworkRecovery()
        serviceScope.launch {
            val saved = settingsManager.loadSeenExecutionIds()
            val now = System.currentTimeMillis()
            synchronized(seenExecutionIds) {
                for (id in saved) seenExecutionIds[id] = now
            }
            // Auto-fail any orphaned running/queued local rows left behind by a previous crash/kill
            runCatching {
                repository.failStaleLocalRuns("Previous session interrupted — marked failed.")
            }
        }
        startQueueWorker()
        listenToWsStreams()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                serviceScope.launch {
                    settingsManager.setServiceEnabled(false)
                    cancelWatchdog(applicationContext)
                    stopSelf()
                }
                return START_NOT_STICKY
            }
            ACTION_SYNC_SMS -> {
                serviceScope.launch { syncRecentSms(forceLookbackMinutes = 120) }
                return START_STICKY
            }
            ACTION_SYNC_ALL_SMS -> {
                if (!_isServiceRunning.value) {
                    startForegroundCompat(buildMinimalNotification("EPA · Syncing SMS"))
                }
                serviceScope.launch {
                    syncAllInboxSms()
                    if (!_isServiceRunning.value) stopSelf()
                }
                return START_STICKY
            }
            ACTION_WAKE_HOME -> {
                serviceScope.launch { performWakeAndHome() }
                return START_STICKY
            }
            ACTION_RETRY_NOW -> {
                serviceScope.launch {
                    AppLogger.i(tag, "Manual retry requested", localOnly = true)
                    configureAndStartTransport()
                }
                return START_STICKY
            }
            ACTION_CANCEL_ACTIVE -> {
                serviceScope.launch {
                    forceCancelActiveUssd("Force-closed by user on phone.")
                }
                return START_STICKY
            }
            ACTION_CLEAR_QUEUE -> {
                serviceScope.launch {
                    forceCancelAll("Queue cleared & force-closed by user on phone.")
                }
                return START_STICKY
            }
            else -> {
                serviceScope.launch {
                    settingsManager.setServiceEnabled(true)
                    scheduleWatchdog(applicationContext)
                    configureAndStartTransport()
                }
                return START_STICKY
            }
        }
    }

    override fun onDestroy() {
        // Cancel any active or queued USSD cleanly so dialogs close and nothing lingers
        AccessibilityStateManager.cancelActiveSession("Gateway service stopped.")
        currentExecJob?.cancel()
        synchronized(queueLock) { pendingQueue.clear() }
        queuedCount.set(0)
        currentExecId = null
        _activeUssd.value = null
        unregisterNetworkRecovery()
        releaseChargeWakeLock()
        AppLogger.remoteSink = null
        AppLogger.remoteForwardEnabled = false
        wsClient.setOnOpenCallback(null)
        wsClient.disconnect()
        transportJob?.cancel()
        heartbeatJob?.cancel()
        workerJob?.cancel()
        wsCollectJob?.cancel()
        wsConfigJob?.cancel()
        wsActionJob?.cancel()
        serviceScope.cancel()
        _isServiceRunning.value = false
        _activeTransport.value = "offline"
        _isOnline.value = false
        _isPaused.value = false
        _statusText.value = "Stopped"
        _diagnostics.value = ConnectionDiagnostics(state = "stopped")
        super.onDestroy()
    }

    private fun registerNetworkRecovery() {
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                wsClient.nudgeReconnect()
            }
        }
        val req = NetworkRequest.Builder()
            .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .build()
        runCatching {
            cm.registerNetworkCallback(req, cb)
            networkCallback = cb
        }
    }

    private fun unregisterNetworkRecovery() {
        val cb = networkCallback ?: return
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
        runCatching { cm.unregisterNetworkCallback(cb) }
        networkCallback = null
    }

    private fun syncChargeWakeLock(cfg: GatewayConfig) {
        val bat = DeviceTelemetry.readBatterySnapshot(applicationContext)
        val shouldHold = cfg.keepAwakeOnCharge && bat.isCharging == true && (bat.tempC == null || bat.tempC < 46.0)
        if (shouldHold) {
            if (chargeWakeLock?.isHeld != true) {
                val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
                @Suppress("DEPRECATION")
                chargeWakeLock = pm.newWakeLock(
                    PowerManager.SCREEN_DIM_WAKE_LOCK or PowerManager.ON_AFTER_RELEASE,
                    "epa:server_charge_awake"
                ).apply {
                    setReferenceCounted(false)
                    acquire(4 * 60 * 60 * 1000L) // Renewed safely on heartbeat, auto-releases if killed
                }
            }
        } else {
            releaseChargeWakeLock()
        }
    }

    private fun releaseChargeWakeLock() {
        runCatching {
            if (chargeWakeLock?.isHeld == true) chargeWakeLock?.release()
        }
        chargeWakeLock = null
    }

    private suspend fun configureAndStartTransport() {
        transportJob?.cancel()
        heartbeatJob?.cancel()
        wsClient.disconnect()

        val cfg = settingsManager.getConfig()
        _isPaused.value = cfg.paused
        updateRemoteLogger(cfg)
        syncChargeWakeLock(cfg)

        val resolvedBase = GatewayUrlResolver.toHttpBase(cfg.serverUrl)
        if (cfg.serverUrl.isBlank() || resolvedBase == null) {
            _isOnline.value = false
            _activeTransport.value = "offline"
            _statusText.value = "Invalid server URL"
            _diagnostics.value = ConnectionDiagnostics(
                state = "error",
                targetUrl = cfg.serverUrl.trim(),
                lastError = "Server URL is missing or invalid",
                tokenConfigured = cfg.deviceToken.isNotBlank()
            )
            AppLogger.e(tag, "Cannot start: invalid server URL '${cfg.serverUrl.trim()}'", localOnly = true)
            updateNotification("EPA · Setup needed")
            return
        }

        if (GatewayUrlResolver.isVercelConsoleUrl(cfg.serverUrl)) {
            _isOnline.value = false
            _activeTransport.value = "offline"
            _statusText.value = "Wrong URL (vercel.com)"
            _diagnostics.value = ConnectionDiagnostics(
                state = "error",
                targetUrl = resolvedBase,
                lastError = "Use your https://<app>.vercel.app URL, not vercel.com console",
                tokenConfigured = cfg.deviceToken.isNotBlank()
            )
            AppLogger.e(tag, "Blocked vercel.com console URL — enter *.vercel.app URL", localOnly = true)
            updateNotification("EPA · Check URL")
            return
        }

        val resolvedMode = resolveTransportMode(cfg)
        _activeTransport.value = resolvedMode
        _diagnostics.value = ConnectionDiagnostics(
            state = "connecting",
            targetUrl = resolvedBase,
            transport = resolvedMode,
            lastAttemptAtMs = System.currentTimeMillis(),
            tokenConfigured = cfg.deviceToken.isNotBlank()
        )
        val tokHint = if (cfg.deviceToken.isNotBlank()) "token=set" else "token=EMPTY"
        AppLogger.i(tag, "Starting mode=$resolvedMode url=$resolvedBase id=${cfg.deviceId} $tokHint", localOnly = true)

        if (resolvedMode == "http") {
            startHttpPollingMode(cfg)
        } else {
            startWebSocketMode(cfg)
        }
    }

    private fun updateRemoteLogger(cfg: GatewayConfig) {
        AppLogger.remoteForwardEnabled = cfg.remoteDebugLogs
        AppLogger.remoteSink = if (cfg.remoteDebugLogs) {
            { msg, ts ->
                serviceScope.launch {
                    if (!wsClient.sendDeviceLog(msg, ts) && cfg.serverUrl.isNotBlank()) {
                        httpClient.postDeviceLog(cfg.serverUrl, cfg.deviceId, cfg.deviceToken, msg, ts)
                    }
                }
            }
        } else {
            null
        }
    }

    private suspend fun resolveTransportMode(cfg: GatewayConfig): String {
        return when (cfg.transportMode.uppercase()) {
            "HTTP_POLL" -> "http"
            "WEBSOCKET" -> "websocket"
            else -> {
                if (GatewayUrlResolver.looksLikeServerlessPollingHost(cfg.serverUrl)) {
                    return "http"
                }
                val health = httpClient.fetchHealth(cfg.serverUrl).getOrNull()
                if (health?.realtime.equals("polling", ignoreCase = true)) "http" else "websocket"
            }
        }
    }

    private suspend fun handleRemoteConfig(remote: RemoteDeviceConfig) {
        val current = settingsManager.getConfig()
        if (remote.version > 0 && remote.version == current.configVersion) return
        val transportChanged = settingsManager.applyRemoteConfig(remote)
        val updated = settingsManager.getConfig()
        _isPaused.value = updated.paused
        updateRemoteLogger(updated)
        syncChargeWakeLock(updated)
        AppLogger.i(tag, "Applied remote config v${updated.configVersion}", localOnly = true)
        updateNotification(if (updated.paused) "EPA · Paused" else "EPA · Online")
        if (transportChanged) {
            configureAndStartTransport()
        } else {
            pushTelemetryNow(includeSims = false)
        }
    }

    private suspend fun handleRemoteAction(action: String) {
        AppLogger.i(tag, "Remote action: $action", localOnly = true)
        when (action.lowercase()) {
            "sync_sms" -> syncRecentSms(forceLookbackMinutes = 120)
            "sync_all_sms" -> syncAllInboxSms()
            "refresh_sims", "ping" -> pushTelemetryNow(includeSims = true)
            "wake_home" -> {
                performWakeAndHome()
                delay(450L)
                pushTelemetryNow(includeSims = false)
            }
            "cancel_ussd" -> forceCancelActiveUssd("Force-closed remotely from dashboard.")
            "clear_queue" -> forceCancelAll("Queue cleared remotely from dashboard.")
            "reconnect" -> configureAndStartTransport()
        }
    }

    private suspend fun pushTelemetryNow(includeSims: Boolean) {
        val cfg = settingsManager.getConfig()
        if (cfg.serverUrl.isBlank()) return
        val info = DeviceTelemetry.buildDeviceInfo(
            applicationContext,
            queuedCount.get(),
            configVersion = cfg.configVersion,
            includeSims = includeSims
        )
        if (!wsClient.sendDeviceInfo(info)) {
            httpClient.sendHeartbeat(cfg.serverUrl, cfg.deviceId, cfg.deviceToken, info)
        }
    }

    private suspend fun performWakeAndHome() {
        val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
        @Suppress("DEPRECATION")
        val screenWake = pm?.newWakeLock(
            PowerManager.SCREEN_BRIGHT_WAKE_LOCK or
                PowerManager.ACQUIRE_CAUSES_WAKEUP or
                PowerManager.ON_AFTER_RELEASE,
            "epa:wake_home"
        )?.apply {
            setReferenceCounted(false)
            acquire(5_000L)
        }
        try {
            withContext(Dispatchers.Main) {
                startActivity(
                    Intent(this@BackgroundUssdService, UssdDialerActivity::class.java).apply {
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION)
                        putExtra(UssdDialerActivity.EXTRA_WAKE_AND_HOME, true)
                    }
                )
            }
            delay(500L)
        } finally {
            runCatching { if (screenWake?.isHeld == true) screenWake.release() }
        }
    }

    private fun startWebSocketMode(cfg: GatewayConfig) {
        _statusText.value = "Connecting"
        updateNotification("EPA · Connecting")

        wsClient.setOnOpenCallback {
            serviceScope.launch {
                val latest = settingsManager.getConfig()
                val now = System.currentTimeMillis()
                _isOnline.value = true
                _isPaused.value = latest.paused
                _activeTransport.value = "websocket"
                _statusText.value = if (latest.paused) "Paused" else "Online"
                _diagnostics.value = _diagnostics.value.copy(
                    state = if (latest.paused) "paused" else "online",
                    transport = "websocket",
                    lastEndpoint = "WS /ws",
                    lastHttpCode = 101,
                    lastSuccessAtMs = now,
                    lastAttemptAtMs = now,
                    lastError = null,
                    consecutiveErrors = 0,
                    nextRetryAtMs = null,
                    tokenConfigured = latest.deviceToken.isNotBlank()
                )
                AppLogger.i(tag, "WS /ws connected (id=${latest.deviceId})", localOnly = true)
                updateNotification(if (latest.paused) "EPA · Paused" else "EPA · Online")
                val info = DeviceTelemetry.buildDeviceInfo(
                    applicationContext,
                    queuedCount.get(),
                    configVersion = latest.configVersion,
                    includeSims = true
                )
                wsClient.sendDeviceInfo(info)
                repository.flushUnsyncedResponses()
                repository.flushPendingSms()
                if (latest.smsForwardEnabled) {
                    syncRecentSms(forceLookbackMinutes = null)
                }
            }
        }

        wsClient.connect(cfg.serverUrl, cfg.deviceId, cfg.deviceToken)

        heartbeatJob = serviceScope.launch {
            var lastPeriodicSmsMs = System.currentTimeMillis()
            while (isActive) {
                delay(90_000L)
                val latest = settingsManager.getConfig()
                syncChargeWakeLock(latest)
                if (wsClient.isConnected.value) {
                    val info = DeviceTelemetry.buildDeviceInfo(
                        applicationContext,
                        queuedCount.get(),
                        configVersion = latest.configVersion,
                        includeSims = false
                    )
                    wsClient.sendDeviceInfo(info)
                    repository.flushUnsyncedResponses()
                    repository.flushPendingSms()
                    val now = System.currentTimeMillis()
                    if (latest.smsForwardEnabled && now - lastPeriodicSmsMs >= 300_000L) {
                        syncRecentSms(forceLookbackMinutes = null)
                        lastPeriodicSmsMs = now
                    }
                }
            }
        }

        transportJob = serviceScope.launch {
            wsClient.failureCount.collect { fails ->
                if (fails > 0 && !wsClient.isConnected.value) {
                    val wsErr = wsClient.lastError.value ?: "WebSocket disconnected"
                    val isAuthErr = wsErr.contains("401") || wsErr.contains("403")
                    _isOnline.value = false
                    _statusText.value = if (isAuthErr) "Auth rejected" else "WS retry #$fails"
                    _diagnostics.value = _diagnostics.value.copy(
                        state = if (isAuthErr) "auth_error" else "reconnecting",
                        transport = "websocket",
                        lastEndpoint = "WS /ws",
                        lastAttemptAtMs = System.currentTimeMillis(),
                        lastError = wsErr,
                        attemptCount = _diagnostics.value.attemptCount + 1,
                        consecutiveErrors = fails
                    )
                    AppLogger.w(tag, "WS err #$fails: $wsErr", localOnly = true)
                    updateNotification(if (isAuthErr) "EPA · Auth error" else "EPA · Offline")
                }
                if (cfg.transportMode.equals("AUTO", ignoreCase = true) && fails >= 3) {
                    AppLogger.w(tag, "Switching to HTTP poll after $fails WS failures", localOnly = true)
                    wsClient.disconnect()
                    _activeTransport.value = "http"
                    startHttpPollingMode(settingsManager.getConfig())
                    return@collect
                }
            }
        }
    }

    private fun startHttpPollingMode(initialCfg: GatewayConfig) {
        heartbeatJob?.cancel()
        transportJob?.cancel()

        val initialBase = GatewayUrlResolver.toHttpBase(initialCfg.serverUrl) ?: initialCfg.serverUrl
        _statusText.value = "Connecting"
        _diagnostics.value = _diagnostics.value.copy(
            state = "connecting",
            targetUrl = initialBase,
            transport = "http",
            tokenConfigured = initialCfg.deviceToken.isNotBlank()
        )
        updateNotification("EPA · Connecting")

        transportJob = serviceScope.launch {
            var lastHeartbeatMs = 0L
            var lastSmsSyncMs = 0L
            var lastWsReprobeMs = System.currentTimeMillis()
            var consecutiveErrors = 0
            var announcedOnline = false

            while (isActive) {
                val cfg = settingsManager.getConfig()
                val baseUrl = GatewayUrlResolver.toHttpBase(cfg.serverUrl) ?: cfg.serverUrl.trim()
                syncChargeWakeLock(cfg)
                val now = System.currentTimeMillis()

                // Re-probe WebSocket every 5m when in AUTO fallback on a non-serverless host
                if (cfg.transportMode.equals("AUTO", ignoreCase = true) &&
                    !GatewayUrlResolver.looksLikeServerlessPollingHost(cfg.serverUrl) &&
                    now - lastWsReprobeMs >= 300_000L
                ) {
                    lastWsReprobeMs = now
                    val health = httpClient.fetchHealth(cfg.serverUrl).getOrNull()
                    if (health != null && health.realtime.equals("websocket", ignoreCase = true)) {
                        AppLogger.i(tag, "Re-probing WebSocket transport", localOnly = true)
                        _activeTransport.value = "websocket"
                        startWebSocketMode(cfg)
                        return@launch
                    }
                }

                // Send telemetry heartbeat every 30s on HTTP poll so remote configs & actions arrive fast!
                if (now - lastHeartbeatMs >= 30_000L || lastHeartbeatMs == 0L) {
                    val info = DeviceTelemetry.buildDeviceInfo(
                        applicationContext,
                        queuedCount.get(),
                        configVersion = cfg.configVersion,
                        includeSims = lastHeartbeatMs == 0L
                    )
                    val hbStart = System.currentTimeMillis()
                    val hb = httpClient.sendHeartbeat(cfg.serverUrl, cfg.deviceId, cfg.deviceToken, info)
                    val hbMs = (System.currentTimeMillis() - hbStart).coerceAtLeast(0L)
                    hb.onSuccess { resp ->
                        val wasFirst = lastHeartbeatMs == 0L
                        lastHeartbeatMs = System.currentTimeMillis()
                        _diagnostics.value = _diagnostics.value.copy(
                            targetUrl = baseUrl,
                            transport = "http",
                            lastEndpoint = "POST /api/device/heartbeat",
                            lastHttpCode = 200,
                            lastLatencyMs = hbMs,
                            lastSuccessAtMs = lastHeartbeatMs,
                            lastAttemptAtMs = lastHeartbeatMs,
                            lastError = null,
                            attemptCount = _diagnostics.value.attemptCount + 1,
                            tokenConfigured = cfg.deviceToken.isNotBlank()
                        )
                        if (wasFirst) {
                            AppLogger.i(tag, "POST /api/device/heartbeat → 200 (${hbMs}ms)", localOnly = true)
                        }
                        resp.config?.let { handleRemoteConfig(it) }
                        resp.actions.orEmpty().forEach { act ->
                            if (act.action.isNotBlank()) handleRemoteAction(act.action)
                        }
                        repository.flushUnsyncedResponses()
                        repository.flushPendingSms()
                        if (cfg.smsForwardEnabled && (lastSmsSyncMs == 0L || now - lastSmsSyncMs >= 300_000L)) {
                            syncRecentSms(forceLookbackMinutes = null)
                            lastSmsSyncMs = now
                        }
                    }.onFailure { err ->
                        val ge = err as? GatewayHttpException
                        val code = ge?.httpCode
                        val msg = err.message ?: "Heartbeat failed"
                        val isAuth = code == 401 || code == 403
                        _diagnostics.value = _diagnostics.value.copy(
                            state = if (isAuth) "auth_error" else "error",
                            targetUrl = baseUrl,
                            transport = "http",
                            lastEndpoint = "POST /api/device/heartbeat",
                            lastHttpCode = code,
                            lastLatencyMs = hbMs,
                            lastAttemptAtMs = System.currentTimeMillis(),
                            lastError = msg,
                            attemptCount = _diagnostics.value.attemptCount + 1,
                            tokenConfigured = cfg.deviceToken.isNotBlank()
                        )
                        AppLogger.e(tag, "POST /api/device/heartbeat failed (${hbMs}ms): $msg", localOnly = true)
                    }
                }

                val latest = settingsManager.getConfig()
                _isPaused.value = latest.paused
                val pollStart = System.currentTimeMillis()
                val urgentActions = mutableListOf<String>()
                val poll = httpClient.pollPendingCommands(
                    latest.serverUrl,
                    latest.deviceId,
                    latest.deviceToken,
                    onUrgentActions = { list -> urgentActions.addAll(list) }
                )
                val pollMs = (System.currentTimeMillis() - pollStart).coerceAtLeast(0L)
                if (urgentActions.isNotEmpty()) {
                    for (act in urgentActions) {
                        handleRemoteAction(act)
                    }
                }
                poll.onSuccess { tasks ->
                    val finishedAt = System.currentTimeMillis()
                    consecutiveErrors = 0
                    _isOnline.value = true
                    _statusText.value = if (latest.paused) "Paused" else "Online"
                    _diagnostics.value = _diagnostics.value.copy(
                        state = if (latest.paused) "paused" else "online",
                        targetUrl = baseUrl,
                        transport = "http",
                        lastEndpoint = "GET /api/ussd/pending",
                        lastHttpCode = 200,
                        lastLatencyMs = pollMs,
                        lastSuccessAtMs = finishedAt,
                        lastAttemptAtMs = finishedAt,
                        lastError = null,
                        attemptCount = _diagnostics.value.attemptCount + 1,
                        consecutiveErrors = 0,
                        nextRetryAtMs = null,
                        tokenConfigured = latest.deviceToken.isNotBlank()
                    )
                    if (!announcedOnline) {
                        announcedOnline = true
                        AppLogger.i(tag, "Online via HTTP poll (${pollMs}ms) → $baseUrl", localOnly = true)
                    }
                    updateNotification(if (latest.paused) "EPA · Paused" else "EPA · Online")
                    if (tasks.isNotEmpty()) {
                        AppLogger.i(tag, "Claimed ${tasks.size} USSD task(s) (${pollMs}ms)", localOnly = true)
                        lastActivityAtMs = finishedAt
                        for (t in tasks) enqueueCommandSafely(t)
                    }
                }.onFailure { err ->
                    announcedOnline = false
                    consecutiveErrors++
                    val ge = err as? GatewayHttpException
                    val code = ge?.httpCode
                    val msg = err.message ?: "Poll failed"
                    val isAuth = code == 401 || code == 403
                    val retryDelay = (4_000L * consecutiveErrors.coerceAtMost(6))
                    val failedAt = System.currentTimeMillis()
                    _isOnline.value = false
                    _statusText.value = when {
                        isAuth -> "Auth rejected ($code)"
                        code != null -> "HTTP $code"
                        else -> "Unreachable"
                    }
                    _diagnostics.value = _diagnostics.value.copy(
                        state = if (isAuth) "auth_error" else "error",
                        targetUrl = baseUrl,
                        transport = "http",
                        lastEndpoint = "GET /api/ussd/pending",
                        lastHttpCode = code,
                        lastLatencyMs = pollMs,
                        lastAttemptAtMs = failedAt,
                        lastError = msg,
                        attemptCount = _diagnostics.value.attemptCount + 1,
                        consecutiveErrors = consecutiveErrors,
                        nextRetryAtMs = failedAt + retryDelay,
                        tokenConfigured = latest.deviceToken.isNotBlank()
                    )
                    updateNotification(if (isAuth) "EPA · Auth error ($code)" else "EPA · Offline")
                    AppLogger.w(tag, "GET /api/ussd/pending err #$consecutiveErrors (${pollMs}ms): $msg", localOnly = true)
                }

                val delayMs = if (consecutiveErrors > 0) {
                    (4_000L * consecutiveErrors.coerceAtMost(6))
                } else {
                    val idleMs = System.currentTimeMillis() - lastActivityAtMs
                    when {
                        idleMs < 120_000L -> latest.pollActiveMs
                        idleMs < 600_000L -> latest.pollIdleMs
                        else -> latest.pollDeepMs
                    }
                }
                delay(delayMs)
            }
        }
    }

    private fun listenToWsStreams() {
        wsCollectJob = serviceScope.launch {
            wsClient.incomingCommands.collect { req ->
                lastActivityAtMs = System.currentTimeMillis()
                enqueueCommandSafely(req)
            }
        }
        wsConfigJob = serviceScope.launch {
            wsClient.incomingConfigs.collect { remote ->
                handleRemoteConfig(remote)
            }
        }
        wsActionJob = serviceScope.launch {
            wsClient.incomingActions.collect { action ->
                handleRemoteAction(action)
            }
        }
    }

    private suspend fun enqueueCommandSafely(req: UssdRequest) {
        val now = System.currentTimeMillis()
        // 1. Stale/expired command guard (never dial an old transfer after an outage)
        val exp = req.expiresAt
        if (exp != null && exp > 0L && now > exp) {
            AppLogger.w(tag, "Skipped expired ${req.executionId}")
            repository.recordAndSendResponse(
                req.executionId,
                req.ussdCode,
                "timeout",
                "Command expired before device received it."
            )
            return
        }
        // 2. Duplicate execution_id LRU guard (persisted across process restarts)
        synchronized(seenExecutionIds) {
            if (seenExecutionIds.containsKey(req.executionId)) {
                AppLogger.w(tag, "Ignored duplicate ${req.executionId}", localOnly = true)
                return
            }
            seenExecutionIds[req.executionId] = now
        }
        settingsManager.recordSeenExecutionId(req.executionId)
        // 3. Respect remote pause switch
        if (settingsManager.getConfig().paused) {
            repository.recordAndSendResponse(
                req.executionId,
                req.ussdCode,
                "failed",
                "Device is paused via remote configuration."
            )
            return
        }
        // 4. Bounded queue cap against floods (inspectable ArrayDeque so queue can be cleared anytime)
        val added = synchronized(queueLock) {
            if (pendingQueue.size < MAX_QUEUE_SIZE) {
                pendingQueue.addLast(req)
                true
            } else {
                false
            }
        }
        if (added) {
            updateActiveUssdUiState()
            queueSignal.trySend(Unit)
        } else {
            AppLogger.w(tag, "Queue full (${MAX_QUEUE_SIZE}); rejected ${req.executionId}")
            repository.recordAndSendResponse(
                req.executionId,
                req.ussdCode,
                "failed",
                "Device queue full (max $MAX_QUEUE_SIZE pending commands)."
            )
        }
    }

    private fun updateActiveUssdUiState() {
        val snapshotCodes: List<String>
        val pendingSize: Int
        synchronized(queueLock) {
            pendingSize = pendingQueue.size
            snapshotCodes = pendingQueue.take(5).map { it.ussdCode }
        }
        val activeId = currentExecId
        val total = pendingSize + if (activeId != null) 1 else 0
        queuedCount.set(total)
        _activeUssd.value = if (activeId == null && pendingSize == 0) {
            null
        } else {
            ActiveUssdUiState(
                executionId = activeId.orEmpty(),
                ussdCode = if (activeId != null) currentExecCode else snapshotCodes.firstOrNull().orEmpty(),
                phase = if (activeId != null) currentExecPhase else "Queued ($pendingSize waiting)",
                totalSteps = if (activeId != null) currentExecSteps else 0,
                startedAtMs = if (activeId != null) currentExecStartedAt else System.currentTimeMillis(),
                isRunning = activeId != null,
                queuedCount = pendingSize,
                queuedCodes = snapshotCodes
            )
        }
    }

    private suspend fun forceCancelActiveUssd(reason: String) {
        val activeId = currentExecId
        val activeCode = currentExecCode
        val cancelledSessionId = AccessibilityStateManager.cancelActiveSession(reason)
        if (cancelledSessionId == null) {
            AccessibilityStateManager.getService()?.forceDismissUssdDialogAsync(returnHome = false)
        }
        val targetId = activeId ?: cancelledSessionId
        if (targetId != null) {
            AppLogger.w(tag, "Force-closing active USSD $targetId: $reason")
            currentExecJob?.cancel(CancellationException(reason))
            if (activeId == null) {
                repository.recordAndSendResponse(targetId, activeCode, "cancelled", reason)
            }
        }
        updateActiveUssdUiState()
    }

    private suspend fun forceCancelAll(reason: String) {
        val drained = mutableListOf<UssdRequest>()
        synchronized(queueLock) {
            while (pendingQueue.isNotEmpty()) {
                drained.add(pendingQueue.removeFirst())
            }
        }
        for (req in drained) {
            AppLogger.w(tag, "Removed queued USSD ${req.executionId} (${req.ussdCode})")
            repository.recordAndSendResponse(req.executionId, req.ussdCode, "cancelled", reason)
        }
        forceCancelActiveUssd(reason)
        updateActiveUssdUiState()
    }

    private fun startQueueWorker() {
        workerJob = serviceScope.launch {
            while (isActive) {
                val req = synchronized(queueLock) {
                    if (pendingQueue.isNotEmpty()) pendingQueue.removeFirst() else null
                }
                if (req == null) {
                    updateActiveUssdUiState()
                    queueSignal.receive()
                    continue
                }
                currentExecId = req.executionId
                currentExecCode = req.ussdCode
                currentExecSteps = req.steps.orEmpty().count { it.isNotBlank() }
                currentExecStartedAt = System.currentTimeMillis()
                currentExecPhase = "Preparing..."
                updateActiveUssdUiState()

                val job = serviceScope.launch {
                    val cfg = settingsManager.getConfig()
                    // Carrier MMI teardown cooldown between consecutive USSD sessions
                    val elapsedSinceLast = System.currentTimeMillis() - lastCommandFinishedAtMs
                    if (lastCommandFinishedAtMs > 0 && elapsedSinceLast < cfg.interCommandDelayMs) {
                        currentExecPhase = "Carrier cooldown..."
                        updateActiveUssdUiState()
                        delay(cfg.interCommandDelayMs - elapsedSinceLast)
                    }
                    // Re-check expiry if command waited inside local device queue
                    val exp = req.expiresAt
                    if (exp != null && exp > 0L && System.currentTimeMillis() > exp) {
                        repository.recordAndSendResponse(
                            req.executionId,
                            req.ussdCode,
                            "timeout",
                            "Command expired while queued on device."
                        )
                        return@launch
                    }
                    executeUssdCommand(req, cfg)
                }
                currentExecJob = job
                try {
                    job.join()
                } finally {
                    currentExecJob = null
                    currentExecId = null
                    currentExecCode = ""
                    currentExecSteps = 0
                    currentExecPhase = ""
                    lastCommandFinishedAtMs = System.currentTimeMillis()
                    updateActiveUssdUiState()
                    updateNotification(if (_isPaused.value) "EPA · Paused" else "EPA · Online")
                }
            }
        }
    }

    private suspend fun executeUssdCommand(req: UssdRequest, cfg: GatewayConfig) {
        val steps = req.steps.orEmpty().map { it.trim() }.filter { it.isNotEmpty() }
        val mode = (req.executionMethod ?: cfg.executionMethod).uppercase()
        val simSlot = req.simSlot ?: cfg.defaultSimSlot.takeIf { it >= 0 }
        val timeoutMs = (req.timeout ?: if (steps.isEmpty()) 25_000L else cfg.tier2TimeoutMs)
            .coerceIn(3_000L, 120_000L)

        lastActivityAtMs = System.currentTimeMillis()
        updateNotification("EPA · Running ${req.ussdCode}")
        AppLogger.i(tag, "Smart Run ${req.ussdCode} (${steps.size} steps, mode=$mode)")

        val isInteractive = mode == "ACCESSIBILITY" || (mode == "AUTO" && steps.isNotEmpty())
        val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
        @Suppress("DEPRECATION")
        val wakeFlags = if (isInteractive && cfg.autoWakeAndHome) {
            PowerManager.SCREEN_BRIGHT_WAKE_LOCK or
                PowerManager.ACQUIRE_CAUSES_WAKEUP or
                PowerManager.ON_AFTER_RELEASE
        } else {
            PowerManager.PARTIAL_WAKE_LOCK
        }
        val wakeLock = pm?.newWakeLock(wakeFlags, "epa:ussd_exec")?.apply {
            setReferenceCounted(false)
            acquire(timeoutMs + 15_000L)
        }

        var terminalReported = false
        try {
            currentExecPhase = if (isInteractive) "Checking screen & lock..." else "Dialing ${req.ussdCode}..."
            updateActiveUssdUiState()
            repository.recordAndSendResponse(req.executionId, req.ussdCode, "running", currentExecPhase)

            val result = when (mode) {
                "TELEPHONY" -> {
                    if (steps.isNotEmpty()) {
                        UssdExecutionResult.Failure("TELEPHONY supports single-shot USSD only.", "error")
                    } else {
                        telephonyExecutor.executeSingleShot(req.ussdCode, simSlot, timeoutMs)
                    }
                }
                "ACCESSIBILITY" -> executeInteractiveTier2(req, steps, simSlot, cfg)
                else -> {
                    if (steps.isEmpty()) {
                        val silent = telephonyExecutor.executeSingleShot(req.ussdCode, simSlot, timeoutMs)
                        // H10: Never blindly re-dial parameterized USSD strings (e.g. *247*1*num*amt*pin#)
                        // via Tier-2 after a Tier-1 failure, avoiding duplicate money transfers.
                        val allowTier2Fallback = !isParameterizedUssd(req.ussdCode)
                        if (silent is UssdExecutionResult.Failure &&
                            silent.status == "failed" &&
                            allowTier2Fallback &&
                            AccessibilityStateManager.isServiceBound.value
                        ) {
                            executeInteractiveTier2(req, steps, simSlot, cfg)
                        } else {
                            silent
                        }
                    } else {
                        executeInteractiveTier2(req, steps, simSlot, cfg)
                    }
                }
            }

            when (result) {
                is UssdExecutionResult.Success -> {
                    val st = if (result.forced) "success_forced" else "success"
                    repository.recordAndSendResponse(req.executionId, req.ussdCode, st, result.message)
                    terminalReported = true
                    AppLogger.i(tag, "Done ${req.ussdCode} [$st]: ${result.message.take(80)}")
                }
                is UssdExecutionResult.Failure -> {
                    repository.recordAndSendResponse(req.executionId, req.ussdCode, result.status, result.reason)
                    terminalReported = true
                    AppLogger.w(tag, "Ended ${req.ussdCode} [${result.status}]: ${result.reason}")
                }
            }
        } catch (ce: CancellationException) {
            val reason = ce.message?.takeIf { it.isNotBlank() } ?: "Force-closed by operator."
            AccessibilityStateManager.clearSession(req.executionId)
            AccessibilityStateManager.getService()?.forceDismissUssdDialogAsync(returnHome = false)
            if (!terminalReported) {
                withContext(kotlinx.coroutines.NonCancellable) {
                    repository.recordAndSendResponse(req.executionId, req.ussdCode, "cancelled", reason)
                }
            }
            throw ce
        } catch (e: Exception) {
            AppLogger.e(tag, "Error ${req.executionId}", e)
            AccessibilityStateManager.clearSession(req.executionId)
            AccessibilityStateManager.getService()?.forceDismissUssdDialogAsync(returnHome = false)
            if (!terminalReported) {
                repository.recordAndSendResponse(
                    req.executionId,
                    req.ussdCode,
                    "failed",
                    "Device error: ${e.message ?: e.javaClass.simpleName}"
                )
            }
        } finally {
            runCatching { if (wakeLock?.isHeld == true) wakeLock.release() }
            lastActivityAtMs = System.currentTimeMillis()
        }
    }

    /**
     * Smart Mode pre-flight gate: checks whether the phone is awake and unlocked before dialing.
     * - If already awake & unlocked: returns null (ready immediately).
     * - If asleep or locked: wakes screen, launches unlock trampoline, attempts swipe-up gesture
     *   for non-secure lockscreens, and polls up to 5s.
     * - If securely locked (PIN/pattern/biometric) or still locked after wake: returns clear error
     *   so the execution auto-fails immediately instead of hanging in "running"/"dialing".
     */
    private suspend fun ensurePhoneAwakeAndUnlocked(req: UssdRequest, cfg: GatewayConfig): String? {
        val initiallyAwake = DeviceTelemetry.isScreenOn(this) == true
        val initiallyLocked = DeviceTelemetry.isKeyguardLocked(this) == true
        if (initiallyAwake && !initiallyLocked) {
            AppLogger.i(tag, "Smart check OK: screen awake & unlocked", localOnly = true)
            return null
        }

        val secure = DeviceTelemetry.isDeviceSecure(this)
        currentExecPhase = if (initiallyLocked) "Waking & unlocking phone..." else "Waking phone screen..."
        updateActiveUssdUiState()
        repository.recordAndSendResponse(req.executionId, req.ussdCode, "running", currentExecPhase)
        AppLogger.i(
            tag,
            "Smart check: awake=$initiallyAwake locked=$initiallyLocked secure=$secure — waking...",
            localOnly = true
        )

        // Launch wake-only trampoline to turn screen on & call requestDismissKeyguard
        withContext(Dispatchers.Main) {
            runCatching {
                startActivity(
                    Intent(this@BackgroundUssdService, UssdDialerActivity::class.java).apply {
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION)
                        putExtra(UssdDialerActivity.EXTRA_WAKE_ONLY, true)
                        putExtra(UssdDialerActivity.EXTRA_WAKE_AND_HOME, false)
                    }
                )
            }
        }

        var swipeAttempted = false
        val maxWaitMs = if (secure && initiallyLocked) 2_500L else 5_000L
        val deadline = System.currentTimeMillis() + maxWaitMs
        while (System.currentTimeMillis() < deadline) {
            delay(250L)
            val awakeNow = DeviceTelemetry.isScreenOn(this) == true
            val lockedNow = DeviceTelemetry.isKeyguardLocked(this) == true
            if (awakeNow && !lockedNow) {
                AppLogger.i(tag, "Smart check OK: phone woke & unlocked", localOnly = true)
                delay(200L)
                return null
            }
            if (awakeNow && lockedNow && !secure && !swipeAttempted &&
                (maxWaitMs - (deadline - System.currentTimeMillis())) >= 1_100L
            ) {
                swipeAttempted = true
                AppLogger.i(tag, "Attempting Accessibility swipe-up unlock", localOnly = true)
                AccessibilityStateManager.getService()?.performUnlockSwipe()
            }
        }

        val finalAwake = DeviceTelemetry.isScreenOn(this) == true
        val finalLocked = DeviceTelemetry.isKeyguardLocked(this) == true
        if (finalLocked && DeviceTelemetry.isDeviceSecure(this)) {
            return "Phone is locked with PIN/pattern — unlock phone or set Screen Lock to None/Swipe for Smart Mode."
        }
        if (finalLocked) {
            return "Could not unlock phone screen automatically — unlock phone and retry."
        }
        if (!finalAwake && cfg.autoWakeAndHome) {
            return "Could not wake phone screen — allow 'Display over other apps' permission."
        }
        return null
    }

    private fun tryDirectPlaceCall(ussdCode: String, simSlot: Int?): String? {
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CALL_PHONE) != PackageManager.PERMISSION_GRANTED) {
            return "CALL_PHONE permission missing."
        }
        val telecom = getSystemService(Context.TELECOM_SERVICE) as? TelecomManager
            ?: return "Telecom service unavailable."
        val uri = Uri.parse("tel:${Uri.encode(ussdCode)}")
        val handle = if (simSlot != null && simSlot >= 0) {
            UssdDialerActivity.resolvePhoneAccountHandle(this, simSlot)
        } else null
        val extras = Bundle().apply {
            if (handle != null) putParcelable(TelecomManager.EXTRA_PHONE_ACCOUNT_HANDLE, handle)
            if (simSlot != null && simSlot >= 0) {
                putInt("com.android.phone.extra.slot", simSlot)
                putInt("simSlot", simSlot)
            }
        }
        return runCatching {
            @Suppress("MissingPermission")
            telecom.placeCall(uri, extras)
            null
        }.getOrElse { e ->
            "Background dial blocked (${e.message ?: e.javaClass.simpleName}) — grant 'Display over other apps'."
        }
    }

    private suspend fun executeInteractiveTier2(
        req: UssdRequest,
        steps: List<String>,
        simSlot: Int?,
        cfg: GatewayConfig
    ): UssdExecutionResult {
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CALL_PHONE) != PackageManager.PERMISSION_GRANTED) {
            return UssdExecutionResult.Failure("CALL_PHONE permission missing.", "error")
        }
        if (!AccessibilityStateManager.isServiceBound.value) {
            return UssdExecutionResult.Failure("Enable 'EPA USSD Automation' Accessibility service.", "error")
        }

        // Smart Mode pre-flight: ensure phone is awake & unlocked BEFORE dialing
        val preflightErr = ensurePhoneAwakeAndUnlocked(req, cfg)
        if (preflightErr != null) {
            return UssdExecutionResult.Failure(preflightErr, "failed")
        }

        // Dismiss any leftover carrier dialog before placing a new call
        AccessibilityStateManager.getService()?.let { svc ->
            if (svc.dismissStaleUssdDialog()) {
                delay(250L)
            }
        }

        // Protect PINs / sensitive steps from progress text & clipboard paste
        val sensitiveSet = buildSet {
            req.sensitiveIndices.orEmpty().forEach { add(it) }
            if (steps.size >= 2) {
                val lastIdx = steps.lastIndex
                val last = steps[lastIdx]
                if (last.length in 4..8 && last.all { it.isDigit() }) add(lastIdx)
            }
        }

        val baseTimeout = (req.tier2TimeoutMs ?: req.timeout ?: cfg.tier2TimeoutMs)
            .coerceIn(10_000L, 120_000L)
        val totalTimeout = maxOf(baseTimeout, (steps.size + 1) * 18_000L).coerceAtMost(120_000L)
        val perStepTimeout = minOf(totalTimeout, 22_000L)

        val session = ActiveUssdSession(
            executionId = req.executionId,
            ussdCode = req.ussdCode,
            steps = steps,
            simSlot = simSlot,
            dismissAfterUssd = cfg.dismissAfterUssd,
            gracePeriodMs = (req.gracePeriodMs ?: cfg.gracePeriodMs).coerceIn(300L, 15_000L),
            stepCooldownMs = (req.stepCooldownMs ?: cfg.stepCooldownMs).coerceIn(300L, 15_000L),
            stepInputDelayMs = (req.stepInputDelayMs ?: cfg.stepInputDelayMs).coerceIn(120L, 2_500L),
            settlingDelayMs = (req.settlingDelayMs ?: cfg.settlingDelayMs).coerceIn(180L, 3_000L),
            perStepTimeoutMs = perStepTimeout,
            sensitiveIndices = sensitiveSet,
            onStepProgress = { msg ->
                if (AccessibilityStateManager.activeSession?.executionId == req.executionId) {
                    currentExecPhase = msg
                    updateActiveUssdUiState()
                    serviceScope.launch {
                        if (AccessibilityStateManager.activeSession?.executionId == req.executionId) {
                            repository.recordAndSendResponse(req.executionId, req.ussdCode, "running", msg)
                        }
                    }
                }
            }
        )

        AccessibilityStateManager.beginSession(session)

        currentExecPhase = "Dialing ${req.ussdCode} · waiting for popup..."
        updateActiveUssdUiState()
        repository.recordAndSendResponse(req.executionId, req.ussdCode, "running", currentExecPhase)

        // Launch trampoline to navigate Home and dial USSD
        val launched = withContext(Dispatchers.Main) {
            runCatching {
                val intent = Intent(this@BackgroundUssdService, UssdDialerActivity::class.java).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION)
                    putExtra(UssdDialerActivity.EXTRA_USSD_CODE, req.ussdCode)
                    putExtra(UssdDialerActivity.EXTRA_EXECUTION_ID, req.executionId)
                    putExtra(UssdDialerActivity.EXTRA_WAKE_AND_HOME, cfg.autoWakeAndHome)
                    if (simSlot != null && simSlot >= 0) {
                        putExtra(UssdDialerActivity.EXTRA_SIM_SLOT, simSlot)
                    }
                }
                startActivity(intent)
                true
            }.getOrDefault(false)
        }

        // Background Activity Launch (BAL) watchdog: if trampoline did not dial within 2.4s, fall back to TelecomManager.placeCall
        val dialWatchJob = serviceScope.launch {
            if (launched) delay(2_400L)
            if (!session.completion.isCompleted && !session.isCancelled.get() && !session.dialDispatched.get()) {
                AppLogger.w(tag, "Dial trampoline slow/blocked — using direct TelecomManager.placeCall fallback", localOnly = true)
                val err = tryDirectPlaceCall(req.ussdCode, simSlot)
                if (err != null) {
                    AccessibilityStateManager.completeSession(
                        req.executionId,
                        UssdExecutionResult.Failure(err, "failed")
                    )
                } else {
                    AccessibilityStateManager.markDialDispatched(req.executionId)
                }
            }
        }

        val outcome = try {
            withTimeoutOrNull(totalTimeout) {
                session.completion.await()
            }
        } finally {
            dialWatchJob.cancel()
            AccessibilityStateManager.clearSession(req.executionId)
        }

        // Clean up any hung dialog on timeout/failure and return Home for the next job
        if (outcome == null || outcome is UssdExecutionResult.Failure) {
            if (cfg.dismissAfterUssd || outcome == null) {
                AccessibilityStateManager.getService()?.forceDismissUssdDialogAsync(returnHome = cfg.autoWakeAndHome)
            }
        } else if (cfg.dismissAfterUssd && cfg.autoWakeAndHome) {
            delay(200L)
            AccessibilityStateManager.getService()?.goHome()
        }

        return outcome ?: UssdExecutionResult.Failure(
            "Timed out after ${totalTimeout / 1000}s waiting for USSD session to finish.",
            "timeout"
        )
    }

    private fun isParameterizedUssd(code: String): Boolean {
        val inner = code.trim().trimStart('*').trimEnd('#')
        // Two or more '*' segments after the root code indicates arguments/transfers (e.g. *247*1*017...*500#)
        return inner.count { it == '*' } >= 2
    }

    private suspend fun syncRecentSms(forceLookbackMinutes: Int?) {
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.READ_SMS) != PackageManager.PERMISSION_GRANTED) {
            return
        }
        val now = System.currentTimeMillis()
        val stored = settingsManager.getLastSyncedSmsTimestamp()
        // M1: 2-minute overlap catches SMS that arrived during clock skew or brief out-of-order writes;
        // gateway deduplicates strictly by SHA-256 fingerprint.
        val sinceTs = when {
            forceLookbackMinutes != null -> now - forceLookbackMinutes * 60_000L
            stored > 0L -> (stored - 120_000L).coerceAtLeast(0L)
            else -> now - 10 * 60_000L
        }

        val subToSlot = HashMap<Int, Int>()
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.READ_PHONE_STATE) ==
            PackageManager.PERMISSION_GRANTED
        ) {
            runCatching {
                val subMgr = getSystemService(Context.TELEPHONY_SUBSCRIPTION_SERVICE) as? SubscriptionManager
                @Suppress("MissingPermission")
                subMgr?.activeSubscriptionInfoList.orEmpty().forEach { info ->
                    if (info.simSlotIndex in 0..3) subToSlot[info.subscriptionId] = info.simSlotIndex
                }
            }
        }

        val items = mutableListOf<SmsItemDto>()
        var maxTs = stored
        try {
            val projection = arrayOf(
                Telephony.Sms.Inbox.ADDRESS,
                Telephony.Sms.Inbox.BODY,
                Telephony.Sms.Inbox.DATE,
                Telephony.Sms.Inbox.SUBSCRIPTION_ID
            )
            contentResolver.query(
                Uri.parse("content://sms/inbox"),
                projection,
                "${Telephony.Sms.Inbox.DATE} > ?",
                arrayOf(sinceTs.toString()),
                "${Telephony.Sms.Inbox.DATE} ASC"
            )?.use { cursor ->
                val addrIdx = cursor.getColumnIndex(Telephony.Sms.Inbox.ADDRESS)
                val bodyIdx = cursor.getColumnIndex(Telephony.Sms.Inbox.BODY)
                val dateIdx = cursor.getColumnIndex(Telephony.Sms.Inbox.DATE)
                val subIdx = cursor.getColumnIndex(Telephony.Sms.Inbox.SUBSCRIPTION_ID)
                while (cursor.moveToNext() && items.size < 50) {
                    val sender = if (addrIdx >= 0) cursor.getString(addrIdx).orEmpty() else "Unknown"
                    val body = if (bodyIdx >= 0) cursor.getString(bodyIdx).orEmpty() else ""
                    val date = if (dateIdx >= 0) cursor.getLong(dateIdx) else now
                    val slot = if (subIdx >= 0) subToSlot[cursor.getInt(subIdx)] else null
                    if (body.isNotBlank()) {
                        items.add(
                            SmsItemDto(
                                sender = sender.ifBlank { "Unknown" },
                                body = body,
                                timestamp = date,
                                simSlot = slot
                            )
                        )
                        if (date > maxTs) maxTs = date
                    }
                }
            }
        } catch (_: Exception) {
            return
        }

        if (items.isEmpty()) return
        // Durable intake: stored in the outbox before sending, so a failed upload is retried.
        repository.receiveSms(items)
        settingsManager.setLastSyncedSmsTimestamp(maxTs)
    }

    /**
     * Reads all inbox SMS on the phone (newest first, up to maxMessages) and uploads them
     * to the gateway in rate-limit-friendly backfill batches of 60 so the full inbox can
     * be viewed inside the web dashboard without triggering historical payment webhooks.
     */
    private suspend fun syncAllInboxSms(maxMessages: Int = 2000) {
        if (!smsFullSyncRunning.compareAndSet(false, true)) return
        try {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.READ_SMS) !=
                PackageManager.PERMISSION_GRANTED
            ) {
                _smsSyncState.value = SmsSyncUiState(
                    syncing = false,
                    lastMessage = "READ_SMS permission not granted."
                )
                return
            }

            val cfg = settingsManager.getConfig()
            if (cfg.serverUrl.isBlank()) {
                _smsSyncState.value = SmsSyncUiState(
                    syncing = false,
                    lastMessage = "Server URL not configured — open Setup first."
                )
                return
            }

            _smsSyncState.value = SmsSyncUiState(syncing = true, syncedCount = 0, totalCount = 0)
            AppLogger.i(tag, "Starting full SMS inbox sync (up to $maxMessages messages)", localOnly = true)

            val subToSlot = HashMap<Int, Int>()
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.READ_PHONE_STATE) ==
                PackageManager.PERMISSION_GRANTED
            ) {
                runCatching {
                    val subMgr = getSystemService(Context.TELEPHONY_SUBSCRIPTION_SERVICE) as? SubscriptionManager
                    @Suppress("MissingPermission")
                    subMgr?.activeSubscriptionInfoList.orEmpty().forEach { info ->
                        if (info.simSlotIndex in 0..3) subToSlot[info.subscriptionId] = info.simSlotIndex
                    }
                }
            }

            val allItems = ArrayList<SmsItemDto>()
            var newestTs = settingsManager.getLastSyncedSmsTimestamp()
            val now = System.currentTimeMillis()
            val projection = arrayOf(
                Telephony.Sms.Inbox.ADDRESS,
                Telephony.Sms.Inbox.BODY,
                Telephony.Sms.Inbox.DATE,
                Telephony.Sms.Inbox.SUBSCRIPTION_ID
            )
            contentResolver.query(
                Uri.parse("content://sms/inbox"),
                projection,
                null,
                null,
                "${Telephony.Sms.Inbox.DATE} DESC"
            )?.use { cursor ->
                val addrIdx = cursor.getColumnIndex(Telephony.Sms.Inbox.ADDRESS)
                val bodyIdx = cursor.getColumnIndex(Telephony.Sms.Inbox.BODY)
                val dateIdx = cursor.getColumnIndex(Telephony.Sms.Inbox.DATE)
                val subIdx = cursor.getColumnIndex(Telephony.Sms.Inbox.SUBSCRIPTION_ID)
                while (cursor.moveToNext() && allItems.size < maxMessages) {
                    val sender = if (addrIdx >= 0) cursor.getString(addrIdx).orEmpty() else "Unknown"
                    val body = if (bodyIdx >= 0) cursor.getString(bodyIdx).orEmpty() else ""
                    val date = if (dateIdx >= 0) cursor.getLong(dateIdx) else now
                    val slot = if (subIdx >= 0) subToSlot[cursor.getInt(subIdx)] else null
                    if (body.isNotBlank()) {
                        allItems.add(
                            SmsItemDto(
                                sender = sender.ifBlank { "Unknown" },
                                body = body,
                                timestamp = date,
                                simSlot = slot
                            )
                        )
                        if (date > newestTs) newestTs = date
                    }
                }
            }

            val total = allItems.size
            if (total == 0) {
                _smsSyncState.value = SmsSyncUiState(
                    syncing = false,
                    syncedCount = 0,
                    totalCount = 0,
                    lastMessage = "Phone SMS inbox is empty.",
                    lastSyncedAtMs = System.currentTimeMillis()
                )
                return
            }

            _smsSyncState.value = SmsSyncUiState(syncing = true, syncedCount = 0, totalCount = total)

            var uploaded = 0
            var failedBatch = false
            val batchSize = 60
            for (i in allItems.indices step batchSize) {
                val end = minOf(i + batchSize, total)
                val chunk = allItems.subList(i, end)
                var ok = repository.deliverSms(chunk, ignoreAllowlist = true, backfill = true)
                if (!ok) {
                    delay(500L)
                    ok = repository.deliverSms(chunk, ignoreAllowlist = true, backfill = true)
                }
                if (!ok) {
                    failedBatch = true
                    break
                }
                uploaded += chunk.size
                _smsSyncState.value = SmsSyncUiState(
                    syncing = true,
                    syncedCount = uploaded,
                    totalCount = total
                )
                if (end < total) delay(150L)
            }

            if (uploaded > 0 && newestTs > 0L) {
                settingsManager.setLastSyncedSmsTimestamp(newestTs)
            }

            val summary = if (failedBatch) {
                "Synced $uploaded / $total SMS (stopped on network error)."
            } else {
                "Synced all $uploaded SMS to server."
            }
            AppLogger.i(tag, summary, localOnly = true)
            _smsSyncState.value = SmsSyncUiState(
                syncing = false,
                syncedCount = uploaded,
                totalCount = total,
                lastMessage = summary,
                lastSyncedAtMs = System.currentTimeMillis()
            )
        } catch (e: Exception) {
            AppLogger.e(tag, "Full SMS sync failed", e)
            _smsSyncState.value = SmsSyncUiState(
                syncing = false,
                lastMessage = "SMS sync failed: ${e.message ?: e.javaClass.simpleName}"
            )
        } finally {
            smsFullSyncRunning.set(false)
        }
    }

    private fun startForegroundCompat(notification: Notification) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun updateNotification(shortLabel: String) {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        nm.notify(NOTIFICATION_ID, buildMinimalNotification(shortLabel))
    }

    /**
     * Ultra-small, single-line, silent foreground notification (no status bar icon,
     * no timestamp, no action-row bloat, hidden on lockscreen).
     */
    private fun buildMinimalNotification(shortLabel: String): Notification {
        val openIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.presence_online)
            .setContentTitle(shortLabel)
            .setOngoing(true)
            .setSilent(true)
            .setShowWhen(false)
            .setOnlyAlertOnce(true)
            .setLocalOnly(true)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setVisibility(NotificationCompat.VISIBILITY_SECRET)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_DEFERRED)
            .setContentIntent(openIntent)
            .build()
    }

    private fun createMinimalNotificationChannel() {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        val channel = NotificationChannel(
            CHANNEL_ID,
            "Gateway",
            NotificationManager.IMPORTANCE_MIN
        ).apply {
            setShowBadge(false)
            setSound(null, null)
            enableLights(false)
            enableVibration(false)
            lockscreenVisibility = Notification.VISIBILITY_SECRET
        }
        nm.createNotificationChannel(channel)
    }

    companion object {
        const val CHANNEL_ID = "epa_min_v2"
        const val NOTIFICATION_ID = 1001
        const val MAX_QUEUE_SIZE = 20
        const val ACTION_START = "com.iot.simmanager.ACTION_START"
        const val ACTION_STOP = "com.iot.simmanager.ACTION_STOP"
        const val ACTION_SYNC_SMS = "com.iot.simmanager.ACTION_SYNC_SMS"
        const val ACTION_WAKE_HOME = "com.iot.simmanager.ACTION_WAKE_HOME"
        const val ACTION_SYNC_ALL_SMS = "com.iot.simmanager.ACTION_SYNC_ALL_SMS"
        const val ACTION_RETRY_NOW = "com.iot.simmanager.ACTION_RETRY_NOW"
        const val ACTION_CANCEL_ACTIVE = "com.iot.simmanager.ACTION_CANCEL_ACTIVE"
        const val ACTION_CLEAR_QUEUE = "com.iot.simmanager.ACTION_CLEAR_QUEUE"
        private const val WATCHDOG_WORK_NAME = "epa_gateway_watchdog"

        private val _isServiceRunning = MutableStateFlow(false)
        val isServiceRunning: StateFlow<Boolean> = _isServiceRunning.asStateFlow()

        private val _isOnline = MutableStateFlow(false)
        val isOnline: StateFlow<Boolean> = _isOnline.asStateFlow()

        private val _isPaused = MutableStateFlow(false)
        val isPaused: StateFlow<Boolean> = _isPaused.asStateFlow()

        private val _activeTransport = MutableStateFlow("offline")
        val activeTransport: StateFlow<String> = _activeTransport.asStateFlow()

        private val _statusText = MutableStateFlow("Stopped")
        val statusText: StateFlow<String> = _statusText.asStateFlow()

        private val _diagnostics = MutableStateFlow(ConnectionDiagnostics())
        val diagnostics: StateFlow<ConnectionDiagnostics> = _diagnostics.asStateFlow()

        private val _activeUssd = MutableStateFlow<ActiveUssdUiState?>(null)
        val activeUssd: StateFlow<ActiveUssdUiState?> = _activeUssd.asStateFlow()

        private val _smsSyncState = MutableStateFlow(SmsSyncUiState())
        val smsSyncState: StateFlow<SmsSyncUiState> = _smsSyncState.asStateFlow()

        fun start(context: Context) {
            ContextCompat.startForegroundService(
                context,
                Intent(context, BackgroundUssdService::class.java).apply { action = ACTION_START }
            )
        }

        fun stop(context: Context) {
            context.startService(
                Intent(context, BackgroundUssdService::class.java).apply { action = ACTION_STOP }
            )
        }

        fun retryNow(context: Context) {
            if (_isServiceRunning.value) {
                context.startService(
                    Intent(context, BackgroundUssdService::class.java).apply { action = ACTION_RETRY_NOW }
                )
            } else {
                start(context)
            }
        }

        fun cancelActiveUssd(context: Context) {
            if (_isServiceRunning.value) {
                context.startService(
                    Intent(context, BackgroundUssdService::class.java).apply { action = ACTION_CANCEL_ACTIVE }
                )
            } else {
                AccessibilityStateManager.cancelActiveSession("Force-closed by user.")
            }
        }

        fun clearQueue(context: Context) {
            if (_isServiceRunning.value) {
                context.startService(
                    Intent(context, BackgroundUssdService::class.java).apply { action = ACTION_CLEAR_QUEUE }
                )
            } else {
                AccessibilityStateManager.cancelActiveSession("Queue cleared by user.")
            }
        }

        fun triggerSmsSync(context: Context) {
            if (!_isServiceRunning.value) return
            context.startService(
                Intent(context, BackgroundUssdService::class.java).apply { action = ACTION_SYNC_SMS }
            )
        }

        fun syncAllSms(context: Context) {
            val intent = Intent(context, BackgroundUssdService::class.java).apply {
                action = ACTION_SYNC_ALL_SMS
            }
            if (_isServiceRunning.value) {
                context.startService(intent)
            } else {
                ContextCompat.startForegroundService(context, intent)
            }
        }

        fun triggerWakeHome(context: Context) {
            context.startService(
                Intent(context, BackgroundUssdService::class.java).apply { action = ACTION_WAKE_HOME }
            )
        }

        fun scheduleWatchdog(context: Context) {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
            val req = PeriodicWorkRequestBuilder<UssdWatchdogWorker>(15, TimeUnit.MINUTES)
                .setConstraints(constraints)
                .build()
            WorkManager.getInstance(context).enqueueUniquePeriodicWork(
                WATCHDOG_WORK_NAME,
                ExistingPeriodicWorkPolicy.KEEP,
                req
            )
        }

        fun cancelWatchdog(context: Context) {
            WorkManager.getInstance(context).cancelUniqueWork(WATCHDOG_WORK_NAME)
        }
    }
}
