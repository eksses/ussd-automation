package com.iot.simmanager.domain.repository

import com.iot.simmanager.data.local.SettingsManager
import com.iot.simmanager.data.local.OutboxDao
import com.iot.simmanager.data.local.OutboxEntity
import com.iot.simmanager.data.local.OutboxStatus
import com.iot.simmanager.data.local.retryBackoffMs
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
    private val settings: SettingsManager,
    private val outboxDao: OutboxDao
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

    private val smsFlushMutex = Mutex()
    @Volatile private var recoveredSending = false

    /** Max attempts before an item is marked FAILED (it keeps being retried at the 1-hour cap). */
    private val maxSmsAttempts = 8

    private fun allowlisted(messages: List<SmsItemDto>, allow: List<String>): List<SmsItemDto> {
        if (allow.isEmpty()) return messages
        val allowedLower = allow.map { it.trim().lowercase() }.toSet()
        return messages.filter { it.sender.trim().lowercase() in allowedLower }
    }

    /**
     * Durable intake: every SMS is written to the outbox BEFORE any network call, so a crash,
     * reboot or timeout can never lose it. Duplicates are ignored by the outbox primary key.
     */
    suspend fun receiveSms(messages: List<SmsItemDto>): Int {
        if (messages.isEmpty()) return 0
        val cfg = settings.getConfig()
        val items = allowlisted(messages, cfg.smsSenderAllowlist)
        if (items.isEmpty()) return 0
        val now = System.currentTimeMillis()
        outboxDao.insertIgnore(items.map { it.toOutbox(now) })
        flushPendingSms()
        return items.size
    }

    private fun SmsItemDto.toOutbox(now: Long): OutboxEntity = OutboxEntity(
        dedupKey = settings.pendingSmsKey(this),
        sender = sender,
        body = body,
        timestamp = timestamp,
        simSlot = simSlot,
        createdAt = now,
        updatedAt = now
    )

    /** Moves SMS from the old DataStore queue (builds before v3) into the outbox, once. */
    private suspend fun migrateLegacyQueue() {
        val legacy = settings.getPendingSms()
        if (legacy.isEmpty()) return
        val now = System.currentTimeMillis()
        outboxDao.insertIgnore(legacy.map { it.toOutbox(now) })
        settings.setPendingSms(emptyList())
    }

    /**
     * Sends due outbox items in chunks of 25. Each item moves PENDING -> SENDING -> SENT.
     * A failure puts the chunk back to PENDING with exponential backoff and jitter.
     * Rows are never deleted here; a successful send marks them SENT.
     */
    suspend fun flushPendingSms(): Int = smsFlushMutex.withLock {
        migrateLegacyQueue()
        if (!recoveredSending) {
            outboxDao.resetSending()
            recoveredSending = true
        }
        var sentCount = 0
        val due = outboxDao.dueItems(System.currentTimeMillis(), 200)
        for (chunk in due.chunked(25)) {
            val keys = chunk.map { it.dedupKey }
            outboxDao.markSending(keys, System.currentTimeMillis())
            val items = chunk.map { SmsItemDto(it.sender, it.body, it.timestamp, it.simSlot) }
            val ok = runCatching { deliverSms(items) }.getOrDefault(false)
            val now = System.currentTimeMillis()
            if (ok) {
                outboxDao.markSent(keys, now)
                sentCount += chunk.size
            } else {
                for (entry in chunk) {
                    val attempts = entry.attempts + 1
                    outboxDao.update(
                        entry.copy(
                            status = if (attempts >= maxSmsAttempts) OutboxStatus.FAILED else OutboxStatus.PENDING,
                            attempts = attempts,
                            nextAttemptAt = now + retryBackoffMs(attempts),
                            lastError = "Server unreachable",
                            updatedAt = now
                        )
                    )
                }
                break
            }
        }
        outboxDao.pruneSent(System.currentTimeMillis() - 30L * 24 * 60 * 60 * 1000)
        sentCount
    }

    /** Operator action: put FAILED items back in the queue and send now. */
    suspend fun retryFailedNow(): Int {
        smsFlushMutex.withLock { outboxDao.resetFailed() }
        return flushPendingSms()
    }

    /**
     * Reconciles with the server: SENT items the server does not have are queued again,
     * covering lost acknowledgements or a server database reset. Safe to repeat.
     */
    suspend fun reconcileWithServer(): Int = smsFlushMutex.withLock {
        val cfg = settings.getConfig()
        if (cfg.serverUrl.isBlank()) return@withLock 0
        val sent = outboxDao.recentSent(System.currentTimeMillis() - 7L * 24 * 60 * 60 * 1000, 200)
        if (sent.isEmpty()) return@withLock 0
        val items = sent.map { SmsItemDto(it.sender, it.body, it.timestamp, it.simSlot) }
        val missing = httpClient.postSmsReconcile(cfg.serverUrl, cfg.deviceId, cfg.deviceToken, items)
            ?: return@withLock 0
        val keys = missing.mapNotNull { sent.getOrNull(it)?.dedupKey }
        if (keys.isNotEmpty()) outboxDao.requeue(keys, System.currentTimeMillis())
        keys.size
    }

    fun outboxCount(status: String): Flow<Int> = outboxDao.countFlow(status)
    fun outboxLastSent(): Flow<Long?> = outboxDao.lastSentFlow()
    fun outboxLastReceived(): Flow<Long?> = outboxDao.lastReceivedFlow()
    fun outboxRecentFailed(): Flow<List<OutboxEntity>> = outboxDao.recentFailedFlow()

    suspend fun clearHistory() {
        dao.clearAll()
    }
}
