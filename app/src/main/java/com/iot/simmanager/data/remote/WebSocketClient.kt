package com.iot.simmanager.data.remote

import android.util.Log
import com.google.gson.Gson
import com.iot.simmanager.data.remote.models.UssdRequest
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import okhttp3.*
import okio.ByteString
import java.util.concurrent.TimeUnit
import javax.inject.Inject
import javax.inject.Singleton

@Singleton
class WebSocketClient @Inject constructor(
    private val client: OkHttpClient,
    private val gson: Gson,
    private val logger: com.iot.simmanager.utils.AppLogger
) {
    private var webSocket: WebSocket? = null
    
    private val _requestsFlow = MutableSharedFlow<UssdRequest>()
    val requestsFlow: SharedFlow<UssdRequest> = _requestsFlow.asSharedFlow()
    
    private val _connectionState = MutableStateFlow<Boolean>(false)
    val connectionState = _connectionState.asStateFlow()

    fun connect(url: String, token: String) {
        val request = Request.Builder()
            .url(url)
            .addHeader("Authorization", "Bearer $token")
            .build()
            
        webSocket = client.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                logger.d("WebSocket", "Connected")
                _connectionState.value = true
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                logger.d("WebSocket", "Message received: $text")
                try {
                    val ussdRequest = gson.fromJson(text, UssdRequest::class.java)
                    _requestsFlow.tryEmit(ussdRequest)
                } catch (e: Exception) {
                    logger.e("WebSocket", "Parse error", e)
                }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                logger.d("WebSocket", "Closed: $reason")
                _connectionState.value = false
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                logger.e("WebSocket", "Failed", t)
                _connectionState.value = false
            }
        })
    }

    fun disconnect() {
        webSocket?.close(1000, "User disconnected")
        webSocket = null
        _connectionState.value = false
    }

    fun sendPayload(json: String) {
        if (_connectionState.value && webSocket != null) {
            webSocket?.send(json)
            logger.d("WebSocket", "Sent outbound payload")
        }
    }
}
