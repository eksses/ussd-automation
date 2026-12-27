package com.iot.simmanager.domain.repository

import com.iot.simmanager.data.local.SettingsManager
import com.iot.simmanager.data.local.UssdResultDao
import com.iot.simmanager.data.local.UssdResultEntity
import com.iot.simmanager.data.remote.HttpGatewayClient
import com.iot.simmanager.data.remote.WebSocketClient
import com.iot.simmanager.data.remote.models.SmsItemDto
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import com.iot.simmanager.data.remote.models.UssdResponsePayload
import kotlinx.coroutines.delay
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
    val recentResults: Flow<List<UssdResultEntity>> = dao.getLatestPerExecution()

    private val terminalStatuses = setOf(
        "success", "success_forced", "failed", "error", "timeout", "cancelled"
    )

    /**
     * Records an execution update locally in Room (append-only, never overwrites prior steps)
     * and delivers via live WebSocket or HTTP fallback. Retries once on terminal statuses so
     * failed/timed-out runs don't stay stuck as "running" on the server during brief glitches.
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

        var delivered = deliverPayload(payload)
        if (!delivered && status.lowercase() in terminalStatuses) {
            delay(600L)
            delivered = deliverPayload(payload)
        }
        if (delivered) {
            dao.markSynced(rowId)
        }
        dao.pruneOld()
        return delivered
    }

    /**
     * Converts any orphaned local running/dialing/queued rows left behind after a crash or
     * force-stop into failed records and notifies the server so nothing remains stuck.
     */
    suspend fun failStaleLocalRuns(reason: String = "Interrupted before completion — marked failed.") {
        val stuck = dao.getStuckActiveExecutions()
        for (item in stuck) {
            recordAndSendResponse(item.executionId, item.ussdCode, "failed", reason)
        }
    }

    suspend fun deleteExecution(executionId: String) {
        dao.deleteByExecutionId(executionId)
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

    suspend fun deliverSms(
        messages: List<SmsItemDto>,
        ignoreAllowlist: Boolean = false,
        backfill: Boolean = false
    ): Boolean {
        if (messages.isEmpty()) return true
        val cfg = settings.getConfig()
        val allow = cfg.smsSenderAllowlist
        val filtered = if (ignoreAllowlist || allow.isEmpty()) {
            messages
        } else {
            val allowedLower = allow.map { it.trim().lowercase() }.toSet()
            messages.filter { msg ->
                val s = msg.sender.trim().lowercase()
                s in allowedLower
            }
        }
        if (filtered.isEmpty()) return true

        if (!backfill) {
            if (filtered.size == 1) {
                val m = filtered[0]
                if (wsClient.sendSms(m.sender, m.body, m.timestamp, m.simSlot)) return true
            } else if (wsClient.sendSmsBatch(filtered)) {
                return true
            }
        }
        if (cfg.serverUrl.isBlank()) return false
        return httpClient.postSmsBatch(
            serverUrl = cfg.serverUrl,
            deviceId = cfg.deviceId,
            deviceToken = cfg.deviceToken,
            messages = filtered,
            backfill = backfill
        )
    }

    suspend fun enqueueFailedSms(messages: List<SmsItemDto>) {
        if (messages.isEmpty()) return
        val cfg = settings.getConfig()
        val allow = cfg.smsSenderAllowlist
        val filtered = if (allow.isEmpty()) {
            messages
        } else {
            val allowedLower = allow.map { it.trim().lowercase() }.toSet()
            messages.filter { it.sender.trim().lowercase() in allowedLower }
        }
        if (filtered.isNotEmpty()) {
            settings.enqueuePendingSms(filtered)
        }
    }

    private val smsFlushMutex = Mutex()

    /**
     * Sends queued SMS in chunks. Only the items actually confirmed are removed
     * (by key), so SMS received while a flush is running are never overwritten.
     */
    suspend fun flushPendingSms(): Int = smsFlushMutex.withLock {
        val pending = settings.getPendingSms()
        if (pending.isEmpty()) return@withLock 0
        val now = System.currentTimeMillis()
        val retry = settings.getPendingSmsRetry()
        // Only SMS whose backoff window has elapsed are attempted now.
        val due = pending.filter { item ->
            (retry[settings.pendingSmsKey(item)]?.nextAtMs ?: 0L) <= now
        }
        var sentCount = 0
        for (chunk in due.chunked(25)) {
            if (deliverSms(chunk)) {
                settings.removePendingSms(chunk)
                sentCount += chunk.size
            } else {
                settings.recordPendingSmsFailure(chunk, System.currentTimeMillis())
                break
            }
        }
        sentCount
    }

    suspend fun clearHistory() {
        dao.clearAll()
    }
}
