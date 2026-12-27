package com.iot.simmanager.data.local

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import androidx.room.Update
import kotlinx.coroutines.flow.Flow

@Dao
interface OutboxDao {
    /** IGNORE on conflict: re-queuing an already stored SMS never changes its state. */
    @Insert(onConflict = OnConflictStrategy.IGNORE)
    suspend fun insertIgnore(items: List<OutboxEntity>): List<Long>

    @Update
    suspend fun update(item: OutboxEntity)

    @Query("SELECT * FROM sms_outbox WHERE status IN ('PENDING','FAILED') AND nextAttemptAt <= :now ORDER BY timestamp ASC LIMIT :limit")
    suspend fun dueItems(now: Long, limit: Int): List<OutboxEntity>

    @Query("UPDATE sms_outbox SET status = 'SENDING', updatedAt = :now WHERE dedupKey IN (:keys)")
    suspend fun markSending(keys: List<String>, now: Long)

    @Query("UPDATE sms_outbox SET status = 'SENT', lastError = NULL, updatedAt = :now WHERE dedupKey IN (:keys)")
    suspend fun markSent(keys: List<String>, now: Long)

    /** Crash recovery: anything left in SENDING belonged to a process that died mid-upload. */
    @Query("UPDATE sms_outbox SET status = 'PENDING' WHERE status = 'SENDING'")
    suspend fun resetSending()

    @Query("UPDATE sms_outbox SET status = 'PENDING', attempts = 0, nextAttemptAt = 0 WHERE status = 'FAILED'")
    suspend fun resetFailed()

    @Query("UPDATE sms_outbox SET status = 'PENDING', nextAttemptAt = 0, updatedAt = :now WHERE dedupKey IN (:keys)")
    suspend fun requeue(keys: List<String>, now: Long)

    @Query("SELECT * FROM sms_outbox WHERE status = 'SENT' AND timestamp >= :since ORDER BY timestamp DESC LIMIT :limit")
    suspend fun recentSent(since: Long, limit: Int): List<OutboxEntity>

    @Query("DELETE FROM sms_outbox WHERE status = 'SENT' AND updatedAt < :before")
    suspend fun pruneSent(before: Long)

    @Query("SELECT COUNT(*) FROM sms_outbox WHERE status = :status")
    fun countFlow(status: String): Flow<Int>

    @Query("SELECT MAX(updatedAt) FROM sms_outbox WHERE status = 'SENT'")
    fun lastSentFlow(): Flow<Long?>

    @Query("SELECT MAX(timestamp) FROM sms_outbox")
    fun lastReceivedFlow(): Flow<Long?>

    @Query("SELECT * FROM sms_outbox WHERE status = 'FAILED' ORDER BY timestamp DESC LIMIT 20")
    fun recentFailedFlow(): Flow<List<OutboxEntity>>
}
