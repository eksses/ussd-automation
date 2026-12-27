package com.iot.simmanager.data.remote

import com.google.gson.Gson
import com.google.gson.reflect.TypeToken
import com.iot.simmanager.data.remote.models.ApiErrorBody
import com.iot.simmanager.data.remote.models.DeviceInfoPayload
import com.iot.simmanager.data.remote.models.DeviceLogPayload
import com.iot.simmanager.data.remote.models.DevicePingResponse
import com.iot.simmanager.data.remote.models.HealthResponse
import com.iot.simmanager.data.remote.models.HeartbeatResponse
import com.iot.simmanager.data.remote.models.SmsBatchHttpPayload
import com.iot.simmanager.data.remote.models.SmsItemDto
import com.iot.simmanager.data.remote.models.UssdRequest
import com.iot.simmanager.data.remote.models.UssdResponsePayload
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import javax.inject.Inject
import javax.inject.Singleton
import javax.net.ssl.SSLException

class GatewayHttpException(
    val httpCode: Int?,
    val errorCode: String?,
    message: String,
    cause: Throwable? = null
) : RuntimeException(message, cause)

/**
 * Dynamic REST gateway client for Unified EPA Protocol v2.2.
 * Parses structured JSON error codes/messages and formats network failures so the
 * Android UI can show actionable connection diagnostics instead of bare "Connecting".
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

    private fun parseHttpFailure(code: Int, rawBody: String): GatewayHttpException {
        val trimmed = rawBody.trim()
        if (trimmed.startsWith("<!doctype", ignoreCase = true) ||
            trimmed.startsWith("<html", ignoreCase = true)
        ) {
            val hint = when (code) {
                401, 403 -> "HTML response — disable Vercel Deployment Protection on this URL"
                404 -> "HTML 404 — check Server URL (use your *.vercel.app root URL)"
                else -> "Server returned HTML instead of JSON — check Server URL"
            }
            return GatewayHttpException(code, "HTML_RESPONSE", "HTTP $code: $hint")
        }
        val parsed = runCatching { gson.fromJson(trimmed, ApiErrorBody::class.java) }.getOrNull()
        val errCode = parsed?.error?.trim()?.takeIf { it.isNotEmpty() }
        val apiMsg = parsed?.message?.trim()?.takeIf { it.isNotEmpty() }
        val hint = when {
            code == 401 -> "Set matching DEVICE_TOKEN in Setup"
            code == 403 -> "Check Phone ID matches token binding"
            code == 404 -> "Route missing — check Server URL"
            code == 429 -> "Rate limited — waiting before retry"
            code == 503 && errCode == "DEVICE_AUTH_NOT_CONFIGURED" -> "Set DEVICE_TOKEN on server"
            code == 503 && errCode == "STORAGE_NOT_CONFIGURED" -> "Configure Postgres/MongoDB on server"
            else -> null
        }
        val summary = buildString {
            append("HTTP ").append(code)
            if (errCode != null) append(" ").append(errCode)
            if (apiMsg != null) {
                append(": ").append(apiMsg)
            } else if (trimmed.isNotEmpty() && errCode == null) {
                append(": ").append(trimmed.take(120))
            }
            if (hint != null && (apiMsg == null || !apiMsg.contains(hint, ignoreCase = true))) {
                append(" (").append(hint).append(")")
            }
        }
        return GatewayHttpException(code, errCode, summary)
    }

    private fun wrapNetworkError(t: Throwable): GatewayHttpException {
        if (t is GatewayHttpException) return t
        val msg = t.message.orEmpty()
        val friendly = when {
            msg.contains("CLEARTEXT", ignoreCase = true) ->
                "Cleartext HTTP blocked by Android — use https://"
            t is UnknownHostException ->
                "DNS failed — check internet connection or Server URL"
            t is SocketTimeoutException ->
                "Connection timed out — server did not respond in time"
            t is SSLException ->
                "TLS/SSL error: ${msg.ifBlank { t.javaClass.simpleName }}"
            t is ConnectException ->
                "Connection refused — server unreachable"
            else -> msg.ifBlank { t.javaClass.simpleName }
        }
        return GatewayHttpException(null, t.javaClass.simpleName, friendly, t)
    }

    private inline fun <T> runGatewayCall(block: () -> T): Result<T> =
        try {
            Result.success(block())
        } catch (ce: CancellationException) {
            throw ce
        } catch (t: Throwable) {
            Result.failure(wrapNetworkError(t))
        }

    private fun validateBase(serverUrl: String): String {
        if (GatewayUrlResolver.isVercelConsoleUrl(serverUrl)) {
            throw GatewayHttpException(
                null,
                "INVALID_URL",
                "Do not use vercel.com console URL — use your https://<app>.vercel.app URL"
            )
        }
        if (GatewayUrlResolver.isCleartextNonLocal(serverUrl)) {
            throw GatewayHttpException(
                null,
                "CLEARTEXT_HTTP",
                "Use https:// (Android blocks plain http:// for non-local hosts)"
            )
        }
        return GatewayUrlResolver.toHttpBase(serverUrl)
            ?: throw GatewayHttpException(null, "INVALID_URL", "Invalid Server URL")
    }

    suspend fun fetchHealth(serverUrl: String): Result<HealthResponse> = withContext(Dispatchers.IO) {
        runGatewayCall {
            val base = validateBase(serverUrl)
            val req = Request.Builder()
                .url("$base/api/health")
                .header("Accept", "application/json")
                .get()
                .build()
            okHttpClient.newCall(req).execute().use { resp ->
                val body = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) throw parseHttpFailure(resp.code, body)
                val trimmed = body.trim()
                if (trimmed.startsWith("<!doctype", ignoreCase = true) ||
                    trimmed.startsWith("<html", ignoreCase = true)
                ) {
                    throw GatewayHttpException(
                        resp.code,
                        "HTML_RESPONSE",
                        "GET /api/health returned HTML instead of JSON — check Server URL"
                    )
                }
                gson.fromJson(body, HealthResponse::class.java) ?: HealthResponse(ok = true)
            }
        }
    }

    /**
     * Verifies DEVICE_TOKEN + X-Device-Id authentication without mutating state.
     * Calls GET /api/device/ping and falls back to GET /api/ussd/pending if 404 (Go/Rust).
     */
    suspend fun testDeviceAuth(
        serverUrl: String,
        deviceId: String,
        deviceToken: String
    ): Result<DevicePingResponse> = withContext(Dispatchers.IO) {
        runGatewayCall {
            val base = validateBase(serverUrl)
            val pingReq = Request.Builder()
                .url("$base/api/device/ping")
                .withDeviceHeaders(deviceId, deviceToken)
                .get()
                .build()
            okHttpClient.newCall(pingReq).execute().use { resp ->
                val body = resp.body?.string().orEmpty()
                if (resp.isSuccessful) {
                    return@runGatewayCall runCatching {
                        gson.fromJson(body, DevicePingResponse::class.java)
                    }.getOrNull() ?: DevicePingResponse(ok = true, deviceId = deviceId)
                }
                if (resp.code != 404) {
                    throw parseHttpFailure(resp.code, body)
                }
            }
            val fallbackReq = Request.Builder()
                .url("$base/api/ussd/pending")
                .withDeviceHeaders(deviceId, deviceToken)
                .get()
                .build()
            okHttpClient.newCall(fallbackReq).execute().use { resp ->
                val body = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) throw parseHttpFailure(resp.code, body)
                DevicePingResponse(ok = true, deviceId = deviceId)
            }
        }
    }

    suspend fun sendHeartbeat(
        serverUrl: String,
        deviceId: String,
        deviceToken: String,
        info: DeviceInfoPayload
    ): Result<HeartbeatResponse> = withContext(Dispatchers.IO) {
        runGatewayCall {
            val base = validateBase(serverUrl)
            val body = gson.toJson(info).toRequestBody(jsonMedia)
            val req = Request.Builder()
                .url("$base/api/device/heartbeat")
                .withDeviceHeaders(deviceId, deviceToken)
                .post(body)
                .build()
            okHttpClient.newCall(req).execute().use { resp ->
                val respBody = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) throw parseHttpFailure(resp.code, respBody)
                runCatching { gson.fromJson(respBody, HeartbeatResponse::class.java) }.getOrNull()
                    ?: HeartbeatResponse(ok = true)
            }
        }
    }

    suspend fun pollPendingCommands(
        serverUrl: String,
        deviceId: String,
        deviceToken: String,
        onUrgentActions: ((List<String>) -> Unit)? = null
    ): Result<List<UssdRequest>> = withContext(Dispatchers.IO) {
        runGatewayCall {
            val base = validateBase(serverUrl)
            val req = Request.Builder()
                .url("$base/api/ussd/pending")
                .withDeviceHeaders(deviceId, deviceToken)
                .get()
                .build()
            okHttpClient.newCall(req).execute().use { resp ->
                val urgentHeader = resp.header("X-EPA-Action").orEmpty().trim()
                if (urgentHeader.isNotEmpty() && onUrgentActions != null) {
                    val actions = urgentHeader.split(',').map { it.trim() }.filter { it.isNotEmpty() }
                    if (actions.isNotEmpty()) onUrgentActions(actions)
                }
                val body = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) throw parseHttpFailure(resp.code, body)
                val trimmed = body.trim()
                if (trimmed.startsWith("<!doctype", ignoreCase = true) ||
                    trimmed.startsWith("<html", ignoreCase = true)
                ) {
                    throw GatewayHttpException(
                        resp.code,
                        "HTML_RESPONSE",
                        "GET /api/ussd/pending returned HTML — check Server URL"
                    )
                }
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
        messages: List<SmsItemDto>,
        backfill: Boolean = false
    ): Boolean = withContext(Dispatchers.IO) {
        if (messages.isEmpty()) return@withContext true
        val base = GatewayUrlResolver.toHttpBase(serverUrl) ?: return@withContext false
        runCatching {
            val payload = SmsBatchHttpPayload(
                messages = messages,
                backfill = if (backfill) true else null
            )
            // Sign the exact JSON bytes sent: HMAC-SHA256(token, "<timestamp>.<json>").
            val json = gson.toJson(payload)
            val ts = System.currentTimeMillis().toString()
            val builder = Request.Builder()
                .url("$base/api/device/sms")
                .withDeviceHeaders(deviceId, deviceToken)
                .post(json.toRequestBody(jsonMedia))
            if (deviceToken.isNotBlank()) {
                builder.header("X-EPA-Timestamp", ts)
                builder.header("X-EPA-Signature", hmacSha256Hex(deviceToken, "$ts.$json"))
            }
            val req = builder.build()
            okHttpClient.newCall(req).execute().use { it.isSuccessful }
        }.getOrDefault(false)
    }

    /**
     * POST /api/device/sms/reconcile. Returns the indexes (into [messages]) that the server does
     * not have, or null if the request failed (the caller then leaves items as they are).
     */
    suspend fun postSmsReconcile(
        serverUrl: String,
        deviceId: String,
        deviceToken: String,
        messages: List<SmsItemDto>
    ): List<Int>? = withContext(Dispatchers.IO) {
        val base = GatewayUrlResolver.toHttpBase(serverUrl) ?: return@withContext null
        runCatching {
            val json = gson.toJson(mapOf("messages" to messages))
            val req = Request.Builder()
                .url("$base/api/device/sms/reconcile")
                .withDeviceHeaders(deviceId, deviceToken)
                .post(json.toRequestBody(jsonMedia))
                .build()
            okHttpClient.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) null
                else gson.fromJson(resp.body?.string().orEmpty(), ReconcileHttpResponse::class.java)?.missing
            }
        }.getOrNull()
    }

    private fun hmacSha256Hex(key: String, message: String): String {
        val mac = javax.crypto.Mac.getInstance("HmacSHA256")
        mac.init(javax.crypto.spec.SecretKeySpec(key.toByteArray(Charsets.UTF_8), "HmacSHA256"))
        return mac.doFinal(message.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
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

/** Response of POST /api/device/sms/reconcile: indexes of messages the server does not have. */
data class ReconcileHttpResponse(val missing: List<Int> = emptyList())
