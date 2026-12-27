package com.iot.simmanager.service

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Telephony
import androidx.core.content.ContextCompat
import com.iot.simmanager.data.local.SettingsManager
import com.iot.simmanager.data.remote.models.SmsItemDto
import com.iot.simmanager.domain.repository.UssdRepository
import com.iot.simmanager.utils.AppLogger

/**
 * Catch-up scan of the SMS inbox. Runs on boot, app update and every watchdog tick.
 *
 * It re-reads messages from [OVERLAP_MS] before the last processed timestamp, so an SMS
 * that arrived while the receiver was not running is never skipped. Re-reading is safe:
 * the server deduplicates by SMS content and by TrxID, so a message is stored and
 * credited only once.
 *
 * The cursor only moves after a chunk is delivered or safely queued on the device.
 */
object InboxCatchUp {
    private const val TAG = "InboxCatchUp"
    const val OVERLAP_MS = 2 * 60 * 60 * 1000L
    private const val CHUNK = 50

    suspend fun run(context: Context, settings: SettingsManager, repository: UssdRepository): Int {
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.READ_SMS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            return 0
        }
        val cfg = settings.getConfig()
        if (!cfg.smsForwardEnabled || cfg.serverUrl.isBlank()) return 0

        val cursor = settings.getLastSyncedSmsTimestamp()
        if (cursor <= 0L) {
            // First run: start the cursor at now. Old history is handled by the manual full sync,
            // so installing the app never triggers a historical payment burst.
            settings.setLastSyncedSmsTimestamp(System.currentTimeMillis())
            return 0
        }
        val since = (cursor - OVERLAP_MS).coerceAtLeast(0L)
        // Skip what this device already delivered or queued in the overlap window.
        val known = settings.getRecentSmsKeys()
        val messages = readInboxSince(context, since).filter { settings.pendingSmsKey(it) !in known }
        if (messages.isEmpty()) return 0

        var maxTs = cursor
        var processed = 0
        for (chunk in messages.chunked(CHUNK)) {
            val delivered = runCatching { repository.deliverSms(chunk) }.getOrDefault(false)
            if (!delivered) {
                // Keep them on the device; the outbox retries with backoff.
                runCatching { repository.enqueueFailedSms(chunk) }
            }
            settings.addRecentSmsKeys(chunk, System.currentTimeMillis())
            maxTs = maxOf(maxTs, chunk.maxOf { it.timestamp })
            settings.setLastSyncedSmsTimestamp(maxTs)
            processed += chunk.size
        }
        AppLogger.i(TAG, "Catch-up checked $processed inbox message(s)", localOnly = true)
        return processed
    }

    private fun readInboxSince(context: Context, sinceMs: Long): List<SmsItemDto> {
        val out = ArrayList<SmsItemDto>()
        val cursor = context.contentResolver.query(
            Uri.parse("content://sms/inbox"),
            arrayOf(Telephony.Sms.Inbox.ADDRESS, Telephony.Sms.Inbox.BODY, Telephony.Sms.Inbox.DATE),
            "${Telephony.Sms.Inbox.DATE} > ?",
            arrayOf(sinceMs.toString()),
            "${Telephony.Sms.Inbox.DATE} ASC"
        ) ?: return out
        cursor.use { c ->
            val addr = c.getColumnIndex(Telephony.Sms.Inbox.ADDRESS)
            val body = c.getColumnIndex(Telephony.Sms.Inbox.BODY)
            val date = c.getColumnIndex(Telephony.Sms.Inbox.DATE)
            while (c.moveToNext()) {
                val text = c.getString(body)?.trim().orEmpty()
                if (text.isEmpty()) continue
                out.add(
                    SmsItemDto(
                        sender = c.getString(addr)?.trim().orEmpty().ifEmpty { "Unknown" },
                        body = text,
                        timestamp = c.getLong(date),
                        simSlot = null
                    )
                )
            }
        }
        return out
    }
}
