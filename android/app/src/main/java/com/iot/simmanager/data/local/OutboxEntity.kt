package com.iot.simmanager.data.local

import androidx.room.Entity
import androidx.room.Index
import androidx.room.PrimaryKey

/** Outbox states. FAILED = 8+ failed attempts; it is still retried (at the 1-hour cap), never dropped. */
object OutboxStatus {
    const val PENDING = "PENDING"
    const val SENDING = "SENDING"
    const val SENT = "SENT"
    const val FAILED = "FAILED"
}

/**
 * Durable SMS outbox. [dedupKey] is the primary key, so the same SMS can never be queued twice
 * on the device, and the server dedups it again on delivery.
 */
@Entity(
    tableName = "sms_outbox",
    indices = [Index(value = ["status"]), Index(value = ["nextAttemptAt"])]
)
data class OutboxEntity(
    @PrimaryKey val dedupKey: String,
    val sender: String,
    val body: String,
    val timestamp: Long,
    val simSlot: Int?,
    val status: String = OutboxStatus.PENDING,
    val attempts: Int = 0,
    val nextAttemptAt: Long = 0L,
    val lastError: String? = null,
    val createdAt: Long,
    val updatedAt: Long
)
