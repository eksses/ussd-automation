package com.iot.simmanager.data.remote

import com.google.gson.Gson
import com.google.gson.reflect.TypeToken
import com.iot.simmanager.data.remote.models.DeviceInfoPayload
import com.iot.simmanager.data.remote.models.DeviceLogPayload
import com.iot.simmanager.data.remote.models.HealthResponse
import com.iot.simmanager.data.remote.models.HeartbeatResponse
import com.iot.simmanager.data.remote.models.SmsBatchHttpPayload
import com.iot.simmanager.data.remote.models.SmsItemDto
import com.iot.simmanager.data.remote.models.UssdRequest
import com.iot.simmanager.data.remote.models.UssdResponsePayload
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import javax.inject.Inject
import javax.inject.Singleton

/**
 * Dynamic REST gateway client for Unified EPA Protocol v2.1.
 * Piggybacks remote device config & actions inside heartbeat responses so Vercel
 * serverless HTTP-polling phones stay remotely configurable with zero extra requests.
 */
@Singleton
class HttpGatewayClient @Inject constructor(
    private val okHttpClient: OkHttpClient,
    private val gson: Gson
) {
    private val jsonMedia = "application/json; charset=utf-8".toMediaType()
    private val requestListType = object : TypeToken<List<UssdRequest>>() {}.type

    private fun Request.Builder.withDeviceHeaders(deviceId: String, deviceToken: String): Request.Builder {
        if (deviceId.isNotBlank()) header("X-Device-Id", deviceId)
        if (deviceToken.isNotBlank()) {
            header("Authorization", "Bearer $deviceToken")
            header("X-Device-Token", deviceToken)
        }
        header("Accept", "application/json")
        return this
    }

    suspend fun fetchHealth(serverUrl: String): Result<HealthResponse> = withContext(Dispatchers.IO) {
        val base = GatewayUrlResolver.toHttpBase(serverUrl)
            ?: return@withContext Result.failure(IllegalArgumentException("Invalid server URL"))
        runCatching {
            val req = Request.Builder()
                .url("$base/api/health")
                .header("Accept", "application/json")
                .get()
                .build()
            okHttpClient.newCall(req).execute().use { resp ->
                val body = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) error("HTTP ${resp.code}: ${body.take(160)}")
                gson.fromJson(body, HealthResponse::class.java) ?: HealthResponse(ok = true)
            }
        }
    }

    suspend fun sendHeartbeat(
        serverUrl: String,
        deviceId: String,
        deviceToken: String,
        info: DeviceInfoPayload
    ): Result<HeartbeatResponse> = withContext(Dispatchers.IO) {
        val base = GatewayUrlResolver.toHttpBase(serverUrl)
            ?: return@withContext Result.failure(IllegalArgumentException("Invalid server URL"))
        runCatching {
            val body = gson.toJson(info).toRequestBody(jsonMedia)
            val req = Request.Builder()
                .url("$base/api/device/heartbeat")
                .withDeviceHeaders(deviceId, deviceToken)
                .post(body)
                .build()
            okHttpClient.newCall(req).execute().use { resp ->
                val respBody = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) error("Heartbeat HTTP ${resp.code}")
                runCatching { gson.fromJson(respBody, HeartbeatResponse::class.java) }.getOrNull()
                    ?: HeartbeatResponse(ok = true)
            }
        }
    }

    suspend fun pollPendingCommands(
        serverUrl: String,
        deviceId: String,
        deviceToken: String
    ): Result<List<UssdRequest>> = withContext(Dispatchers.IO) {
        val base = GatewayUrlResolver.toHttpBase(serverUrl)
            ?: return@withContext Result.failure(IllegalArgumentException("Invalid server URL"))
        runCatching {
            val req = Request.Builder()
                .url("$base/api/ussd/pending")
                .withDeviceHeaders(deviceId, deviceToken)
                .get()
                .build()
            okHttpClient.newCall(req).execute().use { resp ->
                val body = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) error("Poll HTTP ${resp.code}: ${body.take(120)}")
                val parsed: List<UssdRequest>? = gson.fromJson(body, requestListType)
                parsed.orEmpty().filter { it.executionId.isNotBlank() && it.ussdCode.isNotBlank() }
            }
        }
    }

    suspend fun postUssdResponse(
        serverUrl: String,
        deviceId: String,
        deviceToken: String,
        payload: UssdResponsePayload
    ): Boolean = withContext(Dispatchers.IO) {
        val base = GatewayUrlResolver.toHttpBase(serverUrl) ?: return@withContext false
        runCatching {
            val body = gson.toJson(payload).toRequestBody(jsonMedia)
            val req = Request.Builder()
                .url("$base/api/ussd/response")
                .withDeviceHeaders(deviceId, deviceToken)
                .post(body)
                .build()
            okHttpClient.newCall(req).execute().use { it.isSuccessful }
        }.getOrDefault(false)
    }

    suspend fun postSmsBatch(
        serverUrl: String,
        deviceId: String,
        deviceToken: String,
        messages: List<SmsItemDto>
    ): Boolean = withContext(Dispatchers.IO) {
        if (messages.isEmpty()) return@withContext true
        val base = GatewayUrlResolver.toHttpBase(serverUrl) ?: return@withContext false
        runCatching {
            val body = gson.toJson(SmsBatchHttpPayload(messages)).toRequestBody(jsonMedia)
            val req = Request.Builder()
                .url("$base/api/device/sms")
                .withDeviceHeaders(deviceId, deviceToken)
                .post(body)
                .build()
            okHttpClient.newCall(req).execute().use { it.isSuccessful }
        }.getOrDefault(false)
    }

    suspend fun postDeviceLog(
        serverUrl: String,
        deviceId: String,
        deviceToken: String,
        message: String,
        timestamp: Long
    ): Boolean = withContext(Dispatchers.IO) {
        val base = GatewayUrlResolver.toHttpBase(serverUrl) ?: return@withContext false
        runCatching {
            val body = gson.toJson(DeviceLogPayload(message = message, timestamp = timestamp))
                .toRequestBody(jsonMedia)
            val req = Request.Builder()
                .url("$base/api/device/logs")
                .withDeviceHeaders(deviceId, deviceToken)
                .post(body)
                .build()
            okHttpClient.newCall(req).execute().use { it.isSuccessful }
        }.getOrDefault(false)
    }
}
