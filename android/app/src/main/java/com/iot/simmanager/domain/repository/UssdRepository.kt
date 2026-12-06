package com.iot.simmanager.domain.repository

import com.iot.simmanager.data.local.SettingsManager
import com.iot.simmanager.data.local.UssdResultDao
import com.iot.simmanager.data.local.UssdResultEntity
import com.iot.simmanager.data.remote.HttpGatewayClient
import com.iot.simmanager.data.remote.WebSocketClient
import com.iot.simmanager.data.remote.models.SmsItemDto
import com.iot.simmanager.data.remote.models.UssdResponsePayload
import kotlinx.coroutines.flow.Flow
import javax.inject.Inject
import javax.inject.Singleton

@Singleton
class UssdRepository @Inject constructor(
    private val dao: UssdResultDao,
    private val wsClient: WebSocketClient,
    private val httpClient: HttpGatewayClient,
    private val settings: SettingsManager
) {
    val recentResults: Flow<List<UssdResultEntity>> = dao.getRecentResults()

    /**
     * Records an execution update locally in Room (append-only, never overwrites prior steps)
     * and delivers via live WebSocket or HTTP fallback. Marks synced=true ONLY when delivery succeeds.
     */
    suspend fun recordAndSendResponse(
        executionId: String,
        ussdCode: String,
        status: String,
        response: String
    ): Boolean {
        val now = System.currentTimeMillis()
        val payload = UssdResponsePayload(
            executionId = executionId,
            status = status,
            response = response,
            timestamp = now
        )
        val rowId = dao.insert(
            UssdResultEntity(
                executionId = executionId,
                ussdCode = ussdCode,
                status = status,
                response = response,
                timestamp = now,
                synced = false
            )
        )

        val delivered = deliverPayload(payload)
        if (delivered) {
            dao.markSynced(rowId)
        }
        dao.pruneOld()
        return delivered
    }

    suspend fun flushUnsyncedResponses(): Int {
        val pending = dao.getUnsyncedResults()
        if (pending.isEmpty()) return 0
        var flushed = 0
        for (item in pending) {
            val payload = UssdResponsePayload(
                executionId = item.executionId,
                status = item.status,
                response = item.response,
                timestamp = item.timestamp
            )
            if (deliverPayload(payload)) {
                dao.markSynced(item.id)
                flushed++
            } else {
                break
            }
        }
        return flushed
    }

    private suspend fun deliverPayload(payload: UssdResponsePayload): Boolean {
        if (wsClient.sendUssdResponse(payload)) {
            return true
        }
        val cfg = settings.getConfig()
        if (cfg.serverUrl.isBlank()) return false
        return httpClient.postUssdResponse(
            serverUrl = cfg.serverUrl,
            deviceId = cfg.deviceId,
            deviceToken = cfg.deviceToken,
            payload = payload
        )
    }

    suspend fun deliverSms(messages: List<SmsItemDto>): Boolean {
        if (messages.isEmpty()) return true
        if (messages.size == 1) {
            val m = messages[0]
            if (wsClient.sendSms(m.sender, m.body, m.timestamp)) return true
        } else if (wsClient.sendSmsBatch(messages)) {
            return true
        }
        val cfg = settings.getConfig()
        if (cfg.serverUrl.isBlank()) return false
        return httpClient.postSmsBatch(
            serverUrl = cfg.serverUrl,
            deviceId = cfg.deviceId,
            deviceToken = cfg.deviceToken,
            messages = messages
        )
    }

    suspend fun clearHistory() {
        dao.clearAll()
    }
}
