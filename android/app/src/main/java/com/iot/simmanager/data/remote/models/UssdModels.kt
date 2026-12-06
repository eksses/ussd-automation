package com.iot.simmanager.data.remote.models

import com.google.gson.annotations.SerializedName

data class UssdRequest(
    @SerializedName("execution_id") val executionId: String = "",
    @SerializedName("ussd_code") val ussdCode: String = "",
    @SerializedName("steps") val steps: List<String>? = emptyList(),
    @SerializedName("timeout") val timeout: Long? = null,
    @SerializedName("sim_slot") val simSlot: Int? = null,
    @SerializedName("grace_period_ms") val gracePeriodMs: Long? = null,
    @SerializedName("step_cooldown_ms") val stepCooldownMs: Long? = null,
    @SerializedName("step_input_delay_ms") val stepInputDelayMs: Long? = null,
    @SerializedName("tier2_timeout_ms") val tier2TimeoutMs: Long? = null,
    @SerializedName("settling_delay_ms") val settlingDelayMs: Long? = null,
    @SerializedName("execution_method") val executionMethod: String? = null,
    @SerializedName("expires_at") val expiresAt: Long? = null,
    @SerializedName("sensitive_indices") val sensitiveIndices: List<Int>? = null
)

data class UssdResponsePayload(
    @SerializedName("type") val type: String = "USSD_RESPONSE",
    @SerializedName("execution_id") val executionId: String,
    @SerializedName("status") val status: String,
    @SerializedName("response") val response: String,
    @SerializedName("timestamp") val timestamp: Long = System.currentTimeMillis()
)

data class SimInfoDto(
    @SerializedName("slot") val slot: Int,
    @SerializedName("carrier") val carrier: String,
    @SerializedName("number") val number: String
)

data class DeviceInfoPayload(
    @SerializedName("type") val type: String = "DEVICE_INFO",
    @SerializedName("sims") val sims: List<SimInfoDto>? = null,
    @SerializedName("battery_level") val batteryLevel: Int? = null,
    @SerializedName("is_charging") val isCharging: Boolean? = null,
    @SerializedName("battery_temp_c") val batteryTempC: Double? = null,
    @SerializedName("signal_level") val signalLevel: Int? = null,
    @SerializedName("is_screen_on") val isScreenOn: Boolean? = null,
    @SerializedName("is_locked") val isLocked: Boolean? = null,
    @SerializedName("is_device_secure") val isDeviceSecure: Boolean? = null,
    @SerializedName("queue_size") val queueSize: Int? = null,
    @SerializedName("config_version") val configVersion: Int? = null,
    @SerializedName("model") val model: String? = null,
    @SerializedName("app_version") val appVersion: String? = null
)

data class RemoteDeviceConfig(
    @SerializedName("version") val version: Int = 1,
    @SerializedName("updated_at") val updatedAt: Long = 0L,
    @SerializedName("transport_mode") val transportMode: String? = null,
    @SerializedName("execution_method") val executionMethod: String? = null,
    @SerializedName("default_sim_slot") val defaultSimSlot: Int? = null,
    @SerializedName("sms_forward_enabled") val smsForwardEnabled: Boolean? = null,
    @SerializedName("remote_debug_logs") val remoteDebugLogs: Boolean? = null,
    @SerializedName("auto_wake_and_home") val autoWakeAndHome: Boolean? = null,
    @SerializedName("dismiss_after_ussd") val dismissAfterUssd: Boolean? = null,
    @SerializedName("keep_awake_on_charge") val keepAwakeOnCharge: Boolean? = null,
    @SerializedName("paused") val paused: Boolean? = null,
    @SerializedName("inter_command_delay_ms") val interCommandDelayMs: Long? = null,
    @SerializedName("poll_active_ms") val pollActiveMs: Long? = null,
    @SerializedName("poll_idle_ms") val pollIdleMs: Long? = null,
    @SerializedName("poll_deep_ms") val pollDeepMs: Long? = null,
    @SerializedName("grace_period_ms") val gracePeriodMs: Long? = null,
    @SerializedName("step_cooldown_ms") val stepCooldownMs: Long? = null,
    @SerializedName("step_input_delay_ms") val stepInputDelayMs: Long? = null,
    @SerializedName("tier2_timeout_ms") val tier2TimeoutMs: Long? = null,
    @SerializedName("settling_delay_ms") val settlingDelayMs: Long? = null,
    @SerializedName("sms_sender_allowlist") val smsSenderAllowlist: List<String>? = null
)

data class DeviceActionDto(
    @SerializedName("id") val id: String? = null,
    @SerializedName("action") val action: String = "",
    @SerializedName("created_at") val createdAt: Long = 0L
)

data class HeartbeatResponse(
    @SerializedName("ok") val ok: Boolean = false,
    @SerializedName("device_id") val deviceId: String? = null,
    @SerializedName("server_time") val serverTime: Long? = null,
    @SerializedName("config_version") val configVersion: Int? = null,
    @SerializedName("config") val config: RemoteDeviceConfig? = null,
    @SerializedName("actions") val actions: List<DeviceActionDto>? = null
)

data class SmsItemDto(
    @SerializedName("sender") val sender: String,
    @SerializedName("body") val body: String,
    @SerializedName("timestamp") val timestamp: Long,
    @SerializedName("sim_slot") val simSlot: Int? = null
)

data class SmsBatchWsPayload(
    @SerializedName("type") val type: String = "DEVICE_SMS_BATCH",
    @SerializedName("messages") val messages: List<SmsItemDto>
)

data class SmsSingleWsPayload(
    @SerializedName("type") val type: String = "DEVICE_SMS",
    @SerializedName("sender") val sender: String,
    @SerializedName("body") val body: String,
    @SerializedName("timestamp") val timestamp: Long,
    @SerializedName("sim_slot") val simSlot: Int? = null
)

data class SmsBatchHttpPayload(
    @SerializedName("messages") val messages: List<SmsItemDto>,
    @SerializedName("backfill") val backfill: Boolean? = null
)

data class DeviceLogPayload(
    @SerializedName("type") val type: String = "DEVICE_LOG",
    @SerializedName("message") val message: String,
    @SerializedName("timestamp") val timestamp: Long
)

data class HealthResponse(
    @SerializedName("ok") val ok: Boolean = false,
    @SerializedName("engine") val engine: String? = null,
    @SerializedName("version") val version: String? = null,
    @SerializedName("realtime") val realtime: String? = null,
    @SerializedName("storage") val storage: String? = null,
    @SerializedName("auth_configured") val authConfigured: Boolean? = null,
    @SerializedName("device_auth_configured") val deviceAuthConfigured: Boolean? = null
)

data class DevicePingResponse(
    @SerializedName("ok") val ok: Boolean = false,
    @SerializedName("device_id") val deviceId: String? = null,
    @SerializedName("engine") val engine: String? = null,
    @SerializedName("realtime") val realtime: String? = null,
    @SerializedName("storage") val storage: String? = null,
    @SerializedName("server_time") val serverTime: Long? = null
)

data class ApiErrorBody(
    @SerializedName("error") val error: String? = null,
    @SerializedName("message") val message: String? = null
)

sealed class UssdExecutionResult {
    data class Success(val message: String, val forced: Boolean = false) : UssdExecutionResult()
    data class Failure(val reason: String, val status: String = "failed") : UssdExecutionResult()
}
