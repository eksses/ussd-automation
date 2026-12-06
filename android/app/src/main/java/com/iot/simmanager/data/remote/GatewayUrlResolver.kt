package com.iot.simmanager.data.remote

import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/**
 * Accepts any server URL the user pastes:
 * - https://my-app.vercel.app
 * - http://192.168.1.10:3000
 * - wss://gateway.example.com/ws
 * - ws://192.168.1.10:3000/ws
 * and derives normalized HTTP base URL and WebSocket /ws URL.
 */
object GatewayUrlResolver {

    fun toHttpBase(raw: String): String? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return null
        val withScheme = when {
            trimmed.startsWith("wss://", ignoreCase = true) -> "https://" + trimmed.substring(6)
            trimmed.startsWith("ws://", ignoreCase = true) -> "http://" + trimmed.substring(5)
            trimmed.startsWith("https://", ignoreCase = true) -> trimmed
            trimmed.startsWith("http://", ignoreCase = true) -> trimmed
            else -> "https://$trimmed"
        }
        val parsed = withScheme.toHttpUrlOrNull() ?: return null
        val cleanPath = parsed.encodedPath
            .trimEnd('/')
            .removeSuffix("/ws")
            .removeSuffix("/api")
            .trimEnd('/')
        val portPart = if ((parsed.scheme == "http" && parsed.port == 80) ||
            (parsed.scheme == "https" && parsed.port == 443)
        ) "" else ":${parsed.port}"
        return "${parsed.scheme}://${parsed.host}$portPart$cleanPath"
    }

    fun toWebSocketUrl(raw: String): String? {
        val httpBase = toHttpBase(raw) ?: return null
        val wsBase = when {
            httpBase.startsWith("https://") -> "wss://" + httpBase.substring(8)
            httpBase.startsWith("http://") -> "ws://" + httpBase.substring(7)
            else -> return null
        }
        return "$wsBase/ws"
    }

    fun looksLikeServerlessPollingHost(raw: String): Boolean {
        val httpBase = toHttpBase(raw) ?: return false
        val host = httpBase.toHttpUrlOrNull()?.host?.lowercase() ?: return false
        return host.endsWith(".vercel.app")
    }
}
