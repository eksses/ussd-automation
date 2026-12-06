package com.iot.simmanager.data.local

import androidx.room.Entity
import androidx.room.Index
import androidx.room.PrimaryKey

/**
 * Append-only execution log entry (auto-generated id avoids clobbering
 * intermediate or retried statuses for the same executionId).
 */
@Entity(
    tableName = "ussd_results",
    indices = [Index(value = ["executionId"]), Index(value = ["timestamp"])]
)
data class UssdResultEntity(
    @PrimaryKey(autoGenerate = true) val id: Long = 0,
    val executionId: String,
    val ussdCode: String,
    val status: String,
    val response: String,
    val timestamp: Long = System.currentTimeMillis(),
    val synced: Boolean = false
)
