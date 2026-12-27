package com.iot.simmanager.data.local

import android.content.Context
import android.os.Build
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.intPreferencesKey
import androidx.datastore.preferences.core.longPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import com.google.gson.Gson
import com.google.gson.reflect.TypeToken
import com.iot.simmanager.data.remote.models.RemoteDeviceConfig
import com.iot.simmanager.data.remote.models.SmsItemDto
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import java.util.UUID
import javax.inject.Inject
import javax.inject.Singleton
import com.iot.simmanager.utils.AppLogger

/** Retry bookkeeping for one queued SMS. */
data class SmsRetryState(val attempts: Int, val nextAtMs: Long)

/** Exponential backoff with jitter: 15s, 30s, 1m, 2m, ... capped at 1 hour. */
fun retryBackoffMs(attempts: Int): Long {
    val shift = (attempts - 1).coerceIn(0, 10)
    val base = (15_000L shl shift).coerceAtMost(3_600_000L)
    // +/-20% jitter so many phones recovering at once do not retry in lockstep.
    val jitter = (base * 0.2 * (kotlin.random.Random.nextDouble() * 2 - 1)).toLong()
    return base + jitter
}

/** Window used to remember delivered SMS for catch-up de-duplication (matches the catch-up overlap). */
private const val RECENT_SMS_WINDOW_MS = 3 * 60 * 60 * 1000L
private const val RECENT_SMS_CAP = 3000

/** Max queued SMS kept on-device while the server is unreachable (payments are never dropped silently below this). */
private const val PENDING_SMS_CAP = 2000

private val Context.dataStore: DataStore<Preferences> by preferencesDataStore(name = "epa_settings")

data class GatewayConfig(
    val serverUrl: String,
    val deviceId: String,
    val deviceToken: String,
    val transportMode: String,       // "AUTO" | "WEBSOCKET" | "HTTP_POLL"
    val executionMethod: String,     // "AUTO" | "ACCESSIBILITY" | "TELEPHONY"
    val defaultSimSlot: Int,         // -1 = system default, 0 = SIM 1, 1 = SIM 2
    val serviceEnabled: Boolean,
    val smsForwardEnabled: Boolean,
    val remoteDebugLogs: Boolean,
    val autoWakeAndHome: Boolean,    // Wake screen, dismiss swipe lock & go Home before multi-layer USSD
    val dismissAfterUssd: Boolean,   // Dismiss carrier dialog & return Home after USSD finishes
    val keepAwakeOnCharge: Boolean,  // Keep dim screen awake while charging (unattended server option)
    val paused: Boolean,             // Remote pause switch
    val interCommandDelayMs: Long,   // Cooldown between back-to-back carrier USSD calls
    val pollActiveMs: Long,
    val pollIdleMs: Long,
    val pollDeepMs: Long,
    val gracePeriodMs: Long,
    val stepCooldownMs: Long,
    val stepInputDelayMs: Long,
    val tier2TimeoutMs: Long,
    val settlingDelayMs: Long,
    val smsSenderAllowlist: List<String>,
    val configVersion: Int
)

@Singleton
class SettingsManager @Inject constructor(
    @ApplicationContext private val context: Context
) {
    private val gson = Gson()
    private val smsListType = object : TypeToken<List<SmsItemDto>>() {}.type
    private val retryMapType = object : TypeToken<Map<String, SmsRetryState>>() {}.type
    private val recentKeysType = object : TypeToken<Map<String, Long>>() {}.type

    private object Keys {
        val SERVER_URL = stringPreferencesKey("server_url")
        val LEGACY_WS_URL = stringPreferencesKey("ws_url")
        val DEVICE_ID = stringPreferencesKey("device_id")
        val DEVICE_TOKEN = stringPreferencesKey("device_token")
        val TRANSPORT_MODE = stringPreferencesKey("transport_mode")
        val EXECUTION_METHOD = stringPreferencesKey("execution_method")
        val DEFAULT_SIM_SLOT = intPreferencesKey("default_sim_slot")
        val SERVICE_ENABLED = booleanPreferencesKey("service_enabled")
        val SMS_FORWARD_ENABLED = booleanPreferencesKey("sms_forward_enabled")
        val REMOTE_DEBUG_LOGS = booleanPreferencesKey("remote_debug_logs")
        val AUTO_WAKE_AND_HOME = booleanPreferencesKey("auto_wake_and_home")
        val DISMISS_AFTER_USSD = booleanPreferencesKey("dismiss_after_ussd")
        val KEEP_AWAKE_ON_CHARGE = booleanPreferencesKey("keep_awake_on_charge")
        val PAUSED = booleanPreferencesKey("remote_paused")
        val LAST_SYNCED_SMS_TS = longPreferencesKey("last_synced_sms_ts")
        val SMS_SENDER_ALLOWLIST = stringPreferencesKey("sms_sender_allowlist")
        val PENDING_SMS_QUEUE = stringPreferencesKey("pending_sms_queue_json")
        val PENDING_SMS_RETRY = stringPreferencesKey("pending_sms_retry_json")
        val RECENT_SMS_KEYS = stringPreferencesKey("recent_sms_keys_json")
        val LAST_RECONCILE_AT = longPreferencesKey("last_reconcile_at")
        val SEEN_EXECUTION_IDS = stringPreferencesKey("seen_execution_ids")
        val CONFIG_VERSION = intPreferencesKey("remote_config_version")

        val INTER_COMMAND_DELAY_MS = longPreferencesKey("inter_command_delay_ms")
        val POLL_ACTIVE_MS = longPreferencesKey("poll_active_ms")
        val POLL_IDLE_MS = longPreferencesKey("poll_idle_ms")
        val POLL_DEEP_MS = longPreferencesKey("poll_deep_ms")
        val GRACE_PERIOD_MS = longPreferencesKey("grace_period_ms")
        val STEP_COOLDOWN_MS = longPreferencesKey("step_cooldown_ms")
        val STEP_INPUT_DELAY_MS = longPreferencesKey("step_input_delay_ms")
        val TIER2_TIMEOUT_MS = longPreferencesKey("tier2_timeout_ms")
        val SETTLING_DELAY_MS = longPreferencesKey("settling_delay_ms")
    }

    private fun defaultDeviceId(): String {
        val rawModel = (Build.MODEL ?: "android")
            .lowercase()
            .replace(Regex("[^a-z0-9]+"), "-")
            .trim('-')
            .take(18)
            .ifEmpty { "android" }
        val suffix = UUID.randomUUID().toString().replace("-", "").take(6)
        return "$rawModel-$suffix"
    }

    val configFlow: Flow<GatewayConfig> = context.dataStore.data.map { prefs ->
        val rawUrl = prefs[Keys.SERVER_URL]
            ?: prefs[Keys.LEGACY_WS_URL]
            ?: ""
        val activeMs = (prefs[Keys.POLL_ACTIVE_MS] ?: 4000L).coerceIn(2000L, 15000L)
        val idleMs = (prefs[Keys.POLL_IDLE_MS] ?: 12000L).coerceIn(activeMs, 30000L)
        val deepMs = (prefs[Keys.POLL_DEEP_MS] ?: 25000L).coerceIn(idleMs, 38000L)
        GatewayConfig(
            serverUrl = rawUrl.trim(),
            deviceId = prefs[Keys.DEVICE_ID].orEmpty().trim(),
            deviceToken = SecretBox.decrypt(prefs[Keys.DEVICE_TOKEN].orEmpty()).trim(),
            transportMode = prefs[Keys.TRANSPORT_MODE] ?: "AUTO",
            executionMethod = prefs[Keys.EXECUTION_METHOD] ?: "AUTO",
            defaultSimSlot = (prefs[Keys.DEFAULT_SIM_SLOT] ?: -1).coerceIn(-1, 3),
            serviceEnabled = prefs[Keys.SERVICE_ENABLED] ?: false,
            smsForwardEnabled = prefs[Keys.SMS_FORWARD_ENABLED] ?: true,
            remoteDebugLogs = prefs[Keys.REMOTE_DEBUG_LOGS] ?: false,
            autoWakeAndHome = prefs[Keys.AUTO_WAKE_AND_HOME] ?: true,
            dismissAfterUssd = prefs[Keys.DISMISS_AFTER_USSD] ?: true,
            keepAwakeOnCharge = prefs[Keys.KEEP_AWAKE_ON_CHARGE] ?: false,
            paused = prefs[Keys.PAUSED] ?: false,
            interCommandDelayMs = (prefs[Keys.INTER_COMMAND_DELAY_MS] ?: 1500L).coerceIn(250L, 15000L),
            pollActiveMs = activeMs,
            pollIdleMs = idleMs,
            pollDeepMs = deepMs,
            gracePeriodMs = (prefs[Keys.GRACE_PERIOD_MS] ?: 2000L).coerceIn(300L, 15000L),
            stepCooldownMs = (prefs[Keys.STEP_COOLDOWN_MS] ?: 2000L).coerceIn(300L, 15000L),
            stepInputDelayMs = (prefs[Keys.STEP_INPUT_DELAY_MS] ?: 350L).coerceIn(50L, 5000L),
            tier2TimeoutMs = (prefs[Keys.TIER2_TIMEOUT_MS] ?: 35000L).coerceIn(5000L, 120000L),
            settlingDelayMs = (prefs[Keys.SETTLING_DELAY_MS] ?: 600L).coerceIn(0L, 5000L),
            smsSenderAllowlist = prefs[Keys.SMS_SENDER_ALLOWLIST]
                .orEmpty()
                .split('\n')
                .map { it.trim() }
                .filter { it.isNotEmpty() }
                .distinct()
                .take(50),
            configVersion = prefs[Keys.CONFIG_VERSION] ?: 0
        )
    }

    val serviceEnabledFlow: Flow<Boolean> = context.dataStore.data.map { it[Keys.SERVICE_ENABLED] ?: false }

    suspend fun ensureDeviceId(): String {
        val current = context.dataStore.data.first()[Keys.DEVICE_ID].orEmpty().trim()
        if (current.isNotEmpty()) return current
        val generated = defaultDeviceId()
        context.dataStore.edit { it[Keys.DEVICE_ID] = generated }
        return generated
    }

    suspend fun getConfig(): GatewayConfig {
        val id = ensureDeviceId()
        return configFlow.first().copy(deviceId = id)
    }

    suspend fun saveConnectionSettings(
        serverUrl: String,
        deviceId: String,
        deviceToken: String,
        transportMode: String,
        executionMethod: String,
        defaultSimSlot: Int,
        smsForwardEnabled: Boolean,
        remoteDebugLogs: Boolean,
        autoWakeAndHome: Boolean = true,
        dismissAfterUssd: Boolean = true,
        keepAwakeOnCharge: Boolean = false
    ) {
        context.dataStore.edit { prefs ->
            prefs[Keys.SERVER_URL] = serverUrl.trim()
            prefs[Keys.DEVICE_ID] = deviceId.trim().ifEmpty { defaultDeviceId() }
            prefs[Keys.DEVICE_TOKEN] = SecretBox.encrypt(deviceToken.trim())
            prefs[Keys.TRANSPORT_MODE] = transportMode
            prefs[Keys.EXECUTION_METHOD] = executionMethod
            prefs[Keys.DEFAULT_SIM_SLOT] = defaultSimSlot.coerceIn(-1, 3)
            prefs[Keys.SMS_FORWARD_ENABLED] = smsForwardEnabled
            prefs[Keys.REMOTE_DEBUG_LOGS] = remoteDebugLogs
            prefs[Keys.AUTO_WAKE_AND_HOME] = autoWakeAndHome
            prefs[Keys.DISMISS_AFTER_USSD] = dismissAfterUssd
            prefs[Keys.KEEP_AWAKE_ON_CHARGE] = keepAwakeOnCharge
        }
    }

    suspend fun saveQuickSetup(serverUrl: String, deviceId: String?, deviceToken: String?) {
        context.dataStore.edit { prefs ->
            prefs[Keys.SERVER_URL] = serverUrl.trim()
            if (!deviceId.isNullOrBlank()) {
                prefs[Keys.DEVICE_ID] = deviceId.trim()
            } else if (prefs[Keys.DEVICE_ID].isNullOrBlank()) {
                prefs[Keys.DEVICE_ID] = defaultDeviceId()
            }
            if (deviceToken != null) {
                prefs[Keys.DEVICE_TOKEN] = SecretBox.encrypt(deviceToken.trim())
            }
        }
    }

    suspend fun saveTimingSettings(
        gracePeriodMs: Long,
        stepCooldownMs: Long,
        stepInputDelayMs: Long,
        tier2TimeoutMs: Long,
        settlingDelayMs: Long,
        interCommandDelayMs: Long = 1500L
    ) {
        context.dataStore.edit { prefs ->
            prefs[Keys.GRACE_PERIOD_MS] = gracePeriodMs.coerceIn(300L, 15000L)
            prefs[Keys.STEP_COOLDOWN_MS] = stepCooldownMs.coerceIn(300L, 15000L)
            prefs[Keys.STEP_INPUT_DELAY_MS] = stepInputDelayMs.coerceIn(50L, 5000L)
            prefs[Keys.TIER2_TIMEOUT_MS] = tier2TimeoutMs.coerceIn(5000L, 120000L)
            prefs[Keys.SETTLING_DELAY_MS] = settlingDelayMs.coerceIn(0L, 5000L)
            prefs[Keys.INTER_COMMAND_DELAY_MS] = interCommandDelayMs.coerceIn(250L, 15000L)
        }
    }

    /**
     * Applies remote configuration pushed by the Node, Go, Rust, or Vercel gateway.
     * Returns true if `transportMode` changed (caller should restart transport).
     */
    suspend fun applyRemoteConfig(remote: RemoteDeviceConfig): Boolean {
        val prev = getConfig()
        var transportChanged = false
        context.dataStore.edit { prefs ->
            remote.transportMode?.trim()?.uppercase()?.takeIf {
                it == "AUTO" || it == "WEBSOCKET" || it == "HTTP_POLL"
            }?.let {
                if (it != prev.transportMode) transportChanged = true
                prefs[Keys.TRANSPORT_MODE] = it
            }
            remote.executionMethod?.trim()?.uppercase()?.takeIf {
                it == "AUTO" || it == "ACCESSIBILITY" || it == "TELEPHONY"
            }?.let { prefs[Keys.EXECUTION_METHOD] = it }

            remote.defaultSimSlot?.let { prefs[Keys.DEFAULT_SIM_SLOT] = it.coerceIn(-1, 3) }
            remote.smsForwardEnabled?.let { prefs[Keys.SMS_FORWARD_ENABLED] = it }
            remote.remoteDebugLogs?.let { prefs[Keys.REMOTE_DEBUG_LOGS] = it }
            remote.autoWakeAndHome?.let { prefs[Keys.AUTO_WAKE_AND_HOME] = it }
            remote.dismissAfterUssd?.let { prefs[Keys.DISMISS_AFTER_USSD] = it }
            remote.keepAwakeOnCharge?.let { prefs[Keys.KEEP_AWAKE_ON_CHARGE] = it }
            remote.paused?.let { prefs[Keys.PAUSED] = it }
            remote.interCommandDelayMs?.let { prefs[Keys.INTER_COMMAND_DELAY_MS] = it.coerceIn(250L, 15000L) }
            remote.pollActiveMs?.let { prefs[Keys.POLL_ACTIVE_MS] = it.coerceIn(2000L, 15000L) }
            remote.pollIdleMs?.let { prefs[Keys.POLL_IDLE_MS] = it.coerceIn(4000L, 30000L) }
            remote.pollDeepMs?.let { prefs[Keys.POLL_DEEP_MS] = it.coerceIn(8000L, 38000L) }
            remote.gracePeriodMs?.let { prefs[Keys.GRACE_PERIOD_MS] = it.coerceIn(300L, 15000L) }
            remote.stepCooldownMs?.let { prefs[Keys.STEP_COOLDOWN_MS] = it.coerceIn(300L, 15000L) }
            remote.stepInputDelayMs?.let { prefs[Keys.STEP_INPUT_DELAY_MS] = it.coerceIn(50L, 5000L) }
            remote.tier2TimeoutMs?.let { prefs[Keys.TIER2_TIMEOUT_MS] = it.coerceIn(5000L, 120000L) }
            remote.settlingDelayMs?.let { prefs[Keys.SETTLING_DELAY_MS] = it.coerceIn(0L, 5000L) }
            remote.smsSenderAllowlist?.let { list ->
                val clean = list.map { it.trim() }.filter { it.isNotEmpty() }.distinct().take(50)
                prefs[Keys.SMS_SENDER_ALLOWLIST] = clean.joinToString("\n")
            }
            if (remote.version > 0) {
                prefs[Keys.CONFIG_VERSION] = remote.version
            }
        }
        return transportChanged
    }

    suspend fun setServiceEnabled(enabled: Boolean) {
        context.dataStore.edit { it[Keys.SERVICE_ENABLED] = enabled }
    }

    suspend fun getLastSyncedSmsTimestamp(): Long {
        return context.dataStore.data.first()[Keys.LAST_SYNCED_SMS_TS] ?: 0L
    }

    suspend fun setLastSyncedSmsTimestamp(ts: Long) {
        context.dataStore.edit { prefs ->
            val prev = prefs[Keys.LAST_SYNCED_SMS_TS] ?: 0L
            if (ts > prev) prefs[Keys.LAST_SYNCED_SMS_TS] = ts
        }
    }

    /** Persistent offline SMS retry queue (bounded to 200 entries; zero Room migration risk). */
    suspend fun enqueuePendingSms(items: List<SmsItemDto>) {
        if (items.isEmpty()) return
        context.dataStore.edit { prefs ->
            val raw = prefs[Keys.PENDING_SMS_QUEUE].orEmpty()
            val existing: MutableList<SmsItemDto> = if (raw.isNotBlank()) {
                runCatching { gson.fromJson<List<SmsItemDto>>(raw, smsListType).orEmpty().toMutableList() }
                    .getOrDefault(mutableListOf())
            } else {
                mutableListOf()
            }
            val seen = HashSet<String>(existing.size + items.size)
            for (e in existing) {
                seen.add("${e.sender}|${e.timestamp}|${e.body.hashCode()}")
            }
            for (item in items) {
                val key = "${item.sender}|${item.timestamp}|${item.body.hashCode()}"
                if (seen.add(key)) existing.add(item)
            }
            if (existing.size > PENDING_SMS_CAP) {
                AppLogger.w("SettingsManager", "SMS retry queue full; dropping oldest ${existing.size - PENDING_SMS_CAP}", localOnly = true)
            }
            val trimmed = if (existing.size > PENDING_SMS_CAP) existing.takeLast(PENDING_SMS_CAP) else existing
            prefs[Keys.PENDING_SMS_QUEUE] = gson.toJson(trimmed)
        }
    }

    suspend fun getPendingSms(): List<SmsItemDto> {
        val raw = context.dataStore.data.first()[Keys.PENDING_SMS_QUEUE].orEmpty()
        if (raw.isBlank()) return emptyList()
        return runCatching { gson.fromJson<List<SmsItemDto>>(raw, smsListType).orEmpty() }
            .getOrDefault(emptyList())
    }

    suspend fun setPendingSms(remaining: List<SmsItemDto>) {
        context.dataStore.edit { prefs ->
            prefs[Keys.PENDING_SMS_QUEUE] = if (remaining.isEmpty()) "" else gson.toJson(remaining.takeLast(PENDING_SMS_CAP))
        }
    }

    /** Removes exactly the given SMS from the queue (by key), keeping anything queued meanwhile. */
    suspend fun removePendingSms(sent: List<SmsItemDto>) {
        if (sent.isEmpty()) return
        val sentKeys = sent.map { pendingSmsKey(it) }.toHashSet()
        context.dataStore.edit { prefs ->
            val raw = prefs[Keys.PENDING_SMS_QUEUE].orEmpty()
            if (raw.isBlank()) return@edit
            val current = runCatching { gson.fromJson<List<SmsItemDto>>(raw, smsListType).orEmpty() }
                .getOrDefault(emptyList())
            val remaining = current.filterNot { pendingSmsKey(it) in sentKeys }
            prefs[Keys.PENDING_SMS_QUEUE] = if (remaining.isEmpty()) "" else gson.toJson(remaining)
            val retryRaw = prefs[Keys.PENDING_SMS_RETRY].orEmpty()
            if (retryRaw.isNotBlank()) {
                val retry = runCatching { gson.fromJson<Map<String, SmsRetryState>>(retryRaw, retryMapType).orEmpty() }
                    .getOrDefault(emptyMap())
                val kept = retry.filterKeys { it !in sentKeys }
                prefs[Keys.PENDING_SMS_RETRY] = if (kept.isEmpty()) "" else gson.toJson(kept)
            }
        }
    }

    /** Stable identity of a queued SMS (sender + timestamp + body hash). */
    fun pendingSmsKey(e: SmsItemDto): String = "${e.sender}|${e.timestamp}|${e.body.hashCode()}"

    suspend fun getLastReconcileAt(): Long = context.dataStore.data.first()[Keys.LAST_RECONCILE_AT] ?: 0L

    suspend fun setLastReconcileAt(ts: Long) {
        context.dataStore.edit { prefs -> prefs[Keys.LAST_RECONCILE_AT] = ts }
    }

    /** Keys of SMS delivered recently (inside the catch-up overlap), so re-reads are not re-sent. */
    suspend fun getRecentSmsKeys(): Set<String> {
        val raw = context.dataStore.data.first()[Keys.RECENT_SMS_KEYS].orEmpty()
        if (raw.isBlank()) return emptySet()
        return runCatching { gson.fromJson<Map<String, Long>>(raw, recentKeysType).orEmpty().keys.toSet() }
            .getOrDefault(emptySet())
    }

    /** Remembers delivered SMS keys for [RECENT_SMS_WINDOW_MS]; bounded to [RECENT_SMS_CAP] entries. */
    suspend fun addRecentSmsKeys(items: List<SmsItemDto>, nowMs: Long) {
        if (items.isEmpty()) return
        context.dataStore.edit { prefs ->
            val raw = prefs[Keys.RECENT_SMS_KEYS].orEmpty()
            val map: MutableMap<String, Long> = if (raw.isBlank()) mutableMapOf() else {
                runCatching { gson.fromJson<Map<String, Long>>(raw, recentKeysType).orEmpty().toMutableMap() }
                    .getOrDefault(mutableMapOf())
            }
            for (item in items) map[pendingSmsKey(item)] = item.timestamp
            val cutoff = nowMs - RECENT_SMS_WINDOW_MS
            val kept = map.filterValues { it >= cutoff }.entries
                .sortedByDescending { it.value }
                .take(RECENT_SMS_CAP)
                .associate { it.key to it.value }
            prefs[Keys.RECENT_SMS_KEYS] = gson.toJson(kept)
        }
    }

    /** Per-SMS retry state: attempts so far and the earliest time the next attempt is allowed. */
    suspend fun getPendingSmsRetry(): Map<String, SmsRetryState> {
        val raw = context.dataStore.data.first()[Keys.PENDING_SMS_RETRY].orEmpty()
        if (raw.isBlank()) return emptyMap()
        return runCatching { gson.fromJson<Map<String, SmsRetryState>>(raw, retryMapType).orEmpty() }
            .getOrDefault(emptyMap())
    }

    /**
     * Records a failed delivery attempt for [items]. Each attempt doubles the wait
     * (15s, 30s, 1m, ... capped at 1h) so an unreachable server is not hammered.
     * SMS are never discarded by this; they stay queued until the server confirms them.
     */
    suspend fun recordPendingSmsFailure(items: List<SmsItemDto>, nowMs: Long) {
        if (items.isEmpty()) return
        context.dataStore.edit { prefs ->
            val raw = prefs[Keys.PENDING_SMS_RETRY].orEmpty()
            val map: MutableMap<String, SmsRetryState> = if (raw.isBlank()) mutableMapOf() else {
                runCatching { gson.fromJson<Map<String, SmsRetryState>>(raw, retryMapType).orEmpty().toMutableMap() }
                    .getOrDefault(mutableMapOf())
            }
            for (item in items) {
                val key = pendingSmsKey(item)
                val attempts = (map[key]?.attempts ?: 0) + 1
                map[key] = SmsRetryState(attempts, nowMs + retryBackoffMs(attempts))
            }
            // Entries are removed by removePendingSms() once the server confirms the SMS.
            prefs[Keys.PENDING_SMS_RETRY] = gson.toJson(map)
        }
    }

    /** Persists recent execution IDs across process kills/reboots to prevent double-dialing. */
    suspend fun loadSeenExecutionIds(): List<String> {
        val raw = context.dataStore.data.first()[Keys.SEEN_EXECUTION_IDS].orEmpty()
        if (raw.isBlank()) return emptyList()
        return raw.split('\n').map { it.trim() }.filter { it.isNotEmpty() }.takeLast(250)
    }

    suspend fun recordSeenExecutionId(executionId: String) {
        val id = executionId.trim()
        if (id.isEmpty()) return
        context.dataStore.edit { prefs ->
            val cur = prefs[Keys.SEEN_EXECUTION_IDS]
                .orEmpty()
                .split('\n')
                .map { it.trim() }
                .filter { it.isNotEmpty() && it != id }
                .toMutableList()
            cur.add(id)
            prefs[Keys.SEEN_EXECUTION_IDS] = cur.takeLast(250).joinToString("\n")
        }
    }
}
