package com.iot.simmanager.data.remote

import com.google.gson.Gson
import com.google.gson.JsonParser
import com.iot.simmanager.data.remote.models.DeviceInfoPayload
import com.iot.simmanager.data.remote.models.DeviceLogPayload
import com.iot.simmanager.data.remote.models.RemoteDeviceConfig
import com.iot.simmanager.data.remote.models.SmsBatchWsPayload
import com.iot.simmanager.data.remote.models.SmsItemDto
import com.iot.simmanager.data.remote.models.SmsSingleWsPayload
import com.iot.simmanager.data.remote.models.UssdRequest
import com.iot.simmanager.data.remote.models.UssdResponsePayload
import com.iot.simmanager.utils.AppLogger
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import javax.inject.Inject
import javax.inject.Singleton
import kotlin.math.min

/**
 * Generation-guarded OkHttp WebSocket client supporting:
 * - USSD commands
 * - Live remote device configuration pushes (`CONFIG_UPDATE`)
 * - Live remote device actions (`DEVICE_ACTION`: wake_home, sync_sms, refresh_sims, reconnect, ping)
 * - Instant reconnect trigger on Android network restoration (`nudgeReconnect`)
 */
@Singleton
class WebSocketClient @Inject constructor(
    private val okHttpClient: OkHttpClient,
    private val gson: Gson
) {
    private val tag = "WebSocket"
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    private val generation = AtomicLong(0L)
    private val consecutiveFailures = AtomicInteger(0)

    @Volatile private var activeSocket: WebSocket? = null
    @Volatile private var shouldReconnect: Boolean = false
    @Volatile private var lastServerUrl: String = ""
    @Volatile private var lastDeviceId: String = ""
    @Volatile private var lastDeviceToken: String = ""
    @Volatile private var reconnectJob: Job? = null

    private val _isConnected = MutableStateFlow(false)
    val isConnected: StateFlow<Boolean> = _isConnected.asStateFlow()

    private val _lastError = MutableStateFlow<String?>(null)
    val lastError: StateFlow<String?> = _lastError.asStateFlow()

    private val _incomingCommands = MutableSharedFlow<UssdRequest>(extraBufferCapacity = 32)
    val incomingCommands: SharedFlow<UssdRequest> = _incomingCommands.asSharedFlow()

    private val _incomingConfigs = MutableSharedFlow<RemoteDeviceConfig>(extraBufferCapacity = 8)
    val incomingConfigs: SharedFlow<RemoteDeviceConfig> = _incomingConfigs.asSharedFlow()

    private val _incomingActions = MutableSharedFlow<String>(extraBufferCapacity = 16)
    val incomingActions: SharedFlow<String> = _incomingActions.asSharedFlow()

    private val _failureCount = MutableStateFlow(0)
    val failureCount: StateFlow<Int> = _failureCount.asStateFlow()

    private var onOpenCallback: (() -> Unit)? = null

    fun setOnOpenCallback(callback: (() -> Unit)?) {
        onOpenCallback = callback
    }

    @Synchronized
    fun connect(serverUrl: String, deviceId: String, deviceToken: String) {
        val wsUrl = GatewayUrlResolver.toWebSocketUrl(serverUrl)
        if (wsUrl == null) {
            _lastError.value = "Invalid server URL"
            return
        }
        reconnectJob?.cancel()
        reconnectJob = null

        val myGen = generation.incrementAndGet()
        activeSocket?.cancel()
        activeSocket = null
        _isConnected.value = false

        shouldReconnect = true
        lastServerUrl = serverUrl
        lastDeviceId = deviceId
        lastDeviceToken = deviceToken
        _lastError.value = null

        val reqBuilder = Request.Builder()
            .url(wsUrl)
            .header("X-Device-Id", deviceId)
        if (deviceToken.isNotBlank()) {
            reqBuilder.header("Authorization", "Bearer $deviceToken")
            reqBuilder.header("X-Device-Token", deviceToken)
        }

        AppLogger.i(tag, "Connecting $wsUrl ($deviceId)", localOnly = true)
        activeSocket = okHttpClient.newWebSocket(reqBuilder.build(), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (generation.get() != myGen) {
                    webSocket.close(1000, "Stale socket")
                    return
                }
                consecutiveFailures.set(0)
                _failureCount.value = 0
                _lastError.value = null
                _isConnected.value = true
                AppLogger.i(tag, "Connected", localOnly = true)
                onOpenCallback?.invoke()
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (generation.get() != myGen) return
                try {
                    val obj = JsonParser.parseString(text).takeIf { it.isJsonObject }?.asJsonObject
                        ?: return
                    val msgType = obj.get("type")?.takeIf { !it.isJsonNull }?.asString?.uppercase().orEmpty()
                    when (msgType) {
                        "CONFIG_UPDATE" -> {
                            val cfgElem = obj.get("config") ?: return
                            val cfg = gson.fromJson(cfgElem, RemoteDeviceConfig::class.java)
                            if (cfg != null) _incomingConfigs.tryEmit(cfg)
                        }
                        "DEVICE_ACTION" -> {
                            val action = obj.get("action")?.takeIf { !it.isJsonNull }?.asString?.trim()?.lowercase().orEmpty()
                            if (action.isNotEmpty()) _incomingActions.tryEmit(action)
                        }
                        else -> {
                            val cmd = gson.fromJson(obj, UssdRequest::class.java)
                            if (cmd != null && cmd.executionId.isNotBlank() && cmd.ussdCode.isNotBlank()) {
                                _incomingCommands.tryEmit(cmd)
                            }
                        }
                    }
                } catch (e: Exception) {
                    AppLogger.w(tag, "Ignored WS frame: ${e.message}", localOnly = true)
                }
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (generation.get() != myGen) return
                _isConnected.value = false
                activeSocket = null
                if (shouldReconnect) scheduleReconnect(myGen)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (generation.get() != myGen) return
                _isConnected.value = false
                activeSocket = null
                val fails = consecutiveFailures.incrementAndGet()
                _failureCount.value = fails
                val codeInfo = response?.code?.let { "HTTP $it · " } ?: ""
                _lastError.value = "$codeInfo${t.message ?: "Offline"}"
                val authRejected = response?.code == 401 || response?.code == 403
                if (shouldReconnect) scheduleReconnect(myGen, minDelayMs = if (authRejected) 30_000L else 3_000L)
            }
        })
    }

    /** Immediately reconnects if currently waiting on backoff (called on network restore). */
    @Synchronized
    fun nudgeReconnect() {
        if (shouldReconnect && !_isConnected.value && lastServerUrl.isNotBlank()) {
            consecutiveFailures.set(0)
            connect(lastServerUrl, lastDeviceId, lastDeviceToken)
        }
    }

    private fun scheduleReconnect(expectedGen: Long, minDelayMs: Long = 3_000L) {
        reconnectJob?.cancel()
        val fails = consecutiveFailures.get().coerceAtLeast(1)
        val backoff = min(60_000L, minDelayMs * (1L shl min(fails - 1, 4)))
        reconnectJob = scope.launch {
            delay(backoff)
            if (shouldReconnect && generation.get() == expectedGen) {
                connect(lastServerUrl, lastDeviceId, lastDeviceToken)
            }
        }
    }

    @Synchronized
    fun disconnect() {
        shouldReconnect = false
        generation.incrementAndGet()
        reconnectJob?.cancel()
        reconnectJob = null
        activeSocket?.close(1000, "Stopped")
        activeSocket = null
        _isConnected.value = false
        consecutiveFailures.set(0)
        _failureCount.value = 0
    }

    fun sendRaw(json: String): Boolean {
        val sock = activeSocket ?: return false
        if (!_isConnected.value) return false
        return try {
            sock.send(json)
        } catch (_: Exception) {
            false
        }
    }

    fun sendUssdResponse(payload: UssdResponsePayload): Boolean = sendRaw(gson.toJson(payload))
    fun sendDeviceInfo(payload: DeviceInfoPayload): Boolean = sendRaw(gson.toJson(payload))
    fun sendSms(sender: String, body: String, timestamp: Long, simSlot: Int? = null): Boolean =
        sendRaw(gson.toJson(SmsSingleWsPayload(sender = sender, body = body, timestamp = timestamp, simSlot = simSlot)))

    fun sendSmsBatch(messages: List<SmsItemDto>): Boolean {
        if (messages.isEmpty()) return true
        return sendRaw(gson.toJson(SmsBatchWsPayload(messages = messages)))
    }

    fun sendDeviceLog(message: String, timestamp: Long): Boolean =
        sendRaw(gson.toJson(DeviceLogPayload(message = message, timestamp = timestamp)))
}
