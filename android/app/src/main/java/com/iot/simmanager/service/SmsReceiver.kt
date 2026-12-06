package com.iot.simmanager.service

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.provider.Telephony
import com.iot.simmanager.data.local.SettingsManager
import com.iot.simmanager.data.remote.models.SmsItemDto
import com.iot.simmanager.domain.repository.UssdRepository
import com.iot.simmanager.utils.AppLogger
import dagger.hilt.android.AndroidEntryPoint
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import javax.inject.Inject

/**
 * Incoming SMS receiver that:
 * - Concatenates multipart SMS PDUs grouped by sender so long payment alerts never truncate.
 * - Uses `goAsync()` with a 9s timeout so Android does not kill the process during HTTP delivery.
 * - Delivers over WebSocket when connected, or transparently falls back to REST (`/api/device/sms`)
 *   for Vercel serverless deployments.
 */
@AndroidEntryPoint
class SmsReceiver : BroadcastReceiver() {

    @Inject lateinit var settingsManager: SettingsManager
    @Inject lateinit var repository: UssdRepository

    override fun onReceive(context: Context, intent: Intent?) {
        if (intent?.action != Telephony.Sms.Intents.SMS_RECEIVED_ACTION) return
        val parts = Telephony.Sms.Intents.getMessagesFromIntent(intent)
        if (parts.isNullOrEmpty()) return

        // Group and concatenate multipart SMS segments in arrival order
        val grouped = LinkedHashMap<String, Pair<StringBuilder, Long>>()
        for (part in parts) {
            val sender = part.displayOriginatingAddress?.trim().orEmpty().ifEmpty { "Unknown" }
            val bodyPart = part.messageBody.orEmpty()
            val ts = part.timestampMillis.takeIf { it > 0L } ?: System.currentTimeMillis()
            val existing = grouped[sender]
            if (existing == null) {
                grouped[sender] = StringBuilder(bodyPart) to ts
            } else {
                existing.first.append(bodyPart)
            }
        }

        val items = grouped.entries
            .map { (sender, pair) ->
                SmsItemDto(
                    sender = sender,
                    body = pair.first.toString().trim(),
                    timestamp = pair.second
                )
            }
            .filter { it.body.isNotEmpty() }

        if (items.isEmpty()) return

        val pending = goAsync()
        CoroutineScope(Dispatchers.IO).launch {
            try {
                withTimeoutOrNull(9_000L) {
                    val cfg = settingsManager.getConfig()
                    if (!cfg.smsForwardEnabled || cfg.serverUrl.isBlank()) return@withTimeoutOrNull
                    val delivered = repository.deliverSms(items)
                    if (delivered) {
                        val maxTs = items.maxOf { it.timestamp }
                        settingsManager.setLastSyncedSmsTimestamp(maxTs)
                        AppLogger.i("SmsReceiver", "Forwarded ${items.size} SMS message(s)", localOnly = true)
                    } else {
                        AppLogger.w("SmsReceiver", "SMS delivery failed; will retry on next sync", localOnly = true)
                    }
                }
            } finally {
                pending.finish()
            }
        }
    }
}
