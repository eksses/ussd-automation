package com.iot.simmanager.utils

import android.util.Log
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

data class LogLine(
    val timestamp: Long,
    val level: String,
    val tag: String,
    val message: String
) {
    fun formatted(): String {
        val sdf = SimpleDateFormat("HH:mm:ss", Locale.US)
        return "[${sdf.format(Date(timestamp))}] [$level/$tag] $message"
    }
}

/**
 * Thread-safe bounded logger. Remote forwarding is opt-in (disabled by default to save
 * battery and mobile data) and marks internal transport logs as `localOnly = true` to
 * eliminate recursive log storms.
 */
object AppLogger {
    private const val MAX_LINES = 250
    private val lock = Any()
    private val buffer = ArrayDeque<LogLine>(MAX_LINES)

    private val _logs = MutableStateFlow<List<LogLine>>(emptyList())
    val logs: StateFlow<List<LogLine>> = _logs.asStateFlow()

    @Volatile
    var remoteForwardEnabled: Boolean = false

    @Volatile
    var remoteSink: ((String, Long) -> Unit)? = null

    fun i(tag: String, message: String, localOnly: Boolean = false) {
        Log.i(tag, message)
        append("I", tag, message, localOnly)
    }

    fun w(tag: String, message: String, localOnly: Boolean = false) {
        Log.w(tag, message)
        append("W", tag, message, localOnly)
    }

    fun e(tag: String, message: String, throwable: Throwable? = null, localOnly: Boolean = false) {
        val full = if (throwable != null) "$message: ${throwable.message}" else message
        Log.e(tag, full, throwable)
        append("E", tag, full, localOnly)
    }

    fun clear() {
        synchronized(lock) {
            buffer.clear()
            _logs.value = emptyList()
        }
    }

    private fun append(level: String, tag: String, message: String, localOnly: Boolean) {
        val now = System.currentTimeMillis()
        val entry = LogLine(now, level, tag, message)
        synchronized(lock) {
            if (buffer.size >= MAX_LINES) {
                buffer.removeFirst()
            }
            buffer.addLast(entry)
            _logs.value = buffer.toList()
        }
        if (!localOnly && remoteForwardEnabled) {
            try {
                remoteSink?.invoke("[$level/$tag] $message", now)
            } catch (_: Exception) {
                // Never propagate sink errors back into logging
            }
        }
    }
}
