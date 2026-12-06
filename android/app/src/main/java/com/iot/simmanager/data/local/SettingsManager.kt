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
import com.iot.simmanager.data.remote.models.RemoteDeviceConfig
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import java.util.UUID
import javax.inject.Inject
import javax.inject.Singleton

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
    val configVersion: Int
)

@Singleton
class SettingsManager @Inject constructor(
    @ApplicationContext private val context: Context
) {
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
            deviceToken = prefs[Keys.DEVICE_TOKEN].orEmpty().trim(),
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
            prefs[Keys.DEVICE_TOKEN] = deviceToken.trim()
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
                prefs[Keys.DEVICE_TOKEN] = deviceToken.trim()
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
}
