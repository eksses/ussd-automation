package com.iot.simmanager.service

import android.Manifest
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.provider.Telephony
import android.telephony.SubscriptionManager
import androidx.core.content.ContextCompat
import com.iot.simmanager.data.local.SettingsManager
import com.iot.simmanager.data.remote.models.SmsItemDto
import com.iot.simmanager.domain.repository.UssdRepository
import com.iot.simmanager.utils.AppLogger
import dagger.hilt.android.AndroidEntryPoint
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import javax.inject.Inject

/**
 * Incoming SMS receiver (v2.2):
 * - Concatenates multipart SMS PDUs grouped by sender so long payment alerts never truncate.
 * - Extracts dual-SIM `sim_slot` index (0 = SIM 1, 1 = SIM 2) from intent extras / SubscriptionManager.
 * - Uses `goAsync()` so Android does not kill the process while the SMS is stored.
 * - Saves every SMS to the durable outbox before sending, so payments are never lost
 *   during network outages, timeouts or crashes.
 */
@AndroidEntryPoint
class SmsReceiver : BroadcastReceiver() {

    @Inject lateinit var settingsManager: SettingsManager
    @Inject lateinit var repository: UssdRepository

    override fun onReceive(context: Context, intent: Intent?) {
        if (intent?.action != Telephony.Sms.Intents.SMS_RECEIVED_ACTION) return
        val parts = Telephony.Sms.Intents.getMessagesFromIntent(intent)
        if (parts.isNullOrEmpty()) return

        val simSlot = resolveSimSlot(context, intent)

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
                    timestamp = pair.second,
                    simSlot = simSlot
                )
            }
            .filter { it.body.isNotEmpty() }

        if (items.isEmpty()) return

        val pending = goAsync()
        CoroutineScope(Dispatchers.IO).launch {
            try {
                val cfg = settingsManager.getConfig()
                if (!cfg.smsForwardEnabled || cfg.serverUrl.isBlank()) return@launch
                // Saved to the durable outbox first, so a timeout or crash cannot lose it.
                repository.receiveSms(items)
                settingsManager.setLastSyncedSmsTimestamp(items.maxOf { it.timestamp })
                AppLogger.i("SmsReceiver", "Accepted ${items.size} SMS into outbox", localOnly = true)
            } catch (e: Exception) {
                AppLogger.w("SmsReceiver", "SMS intake error: ${e.message}", localOnly = true)
            } finally {
                pending.finish()
            }
        }
    }

    private fun resolveSimSlot(context: Context, intent: Intent): Int? {
        val extras = intent.extras ?: return null
        val subId = extras.getInt(
            "android.telephony.extra.SUBSCRIPTION_INDEX",
            extras.getInt("subscription", SubscriptionManager.INVALID_SUBSCRIPTION_ID)
        )
        if (subId != SubscriptionManager.INVALID_SUBSCRIPTION_ID &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.READ_PHONE_STATE) ==
            PackageManager.PERMISSION_GRANTED
        ) {
            val subMgr = context.getSystemService(Context.TELEPHONY_SUBSCRIPTION_SERVICE) as? SubscriptionManager
            @Suppress("MissingPermission")
            val slot = subMgr?.getActiveSubscriptionInfo(subId)?.simSlotIndex
            if (slot != null && slot in 0..3) return slot
        }
        val directSlot = when {
            extras.containsKey("slot") -> extras.getInt("slot", -1)
            extras.containsKey("simSlot") -> extras.getInt("simSlot", -1)
            extras.containsKey("phone") -> extras.getInt("phone", -1)
            else -> -1
        }
        return directSlot.takeIf { it in 0..3 }
    }
}
