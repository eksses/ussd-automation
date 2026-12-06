package com.iot.simmanager.data.remote

import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/**
 * Accepts any server URL the user pastes:
 * - https://my-app.vercel.app
 * - https://my-app.vercel.app/api/health
 * - http://127.0.0.1:3000
 * - wss://gateway.example.com/ws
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
        var cleanPath = parsed.encodedPath.trimEnd('/')
        val apiIdx = cleanPath.indexOf("/api")
        if (apiIdx >= 0 && (apiIdx + 4 == cleanPath.length || cleanPath[apiIdx + 4] == '/')) {
            cleanPath = cleanPath.substring(0, apiIdx)
        }
        val wsIdx = cleanPath.indexOf("/ws")
        if (wsIdx >= 0 && (wsIdx + 3 == cleanPath.length || cleanPath[wsIdx + 3] == '/')) {
            cleanPath = cleanPath.substring(0, wsIdx)
        }
        cleanPath = cleanPath.trimEnd('/')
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

    fun isVercelConsoleUrl(raw: String): Boolean {
        val httpBase = toHttpBase(raw) ?: return false
        val host = httpBase.toHttpUrlOrNull()?.host?.lowercase() ?: return false
        return host == "vercel.com" || host == "www.vercel.com"
    }

    fun isCleartextNonLocal(raw: String): Boolean {
        val httpBase = toHttpBase(raw) ?: return false
        val parsed = httpBase.toHttpUrlOrNull() ?: return false
        if (parsed.scheme != "http") return false
        val host = parsed.host.lowercase()
        return host != "localhost" && host != "127.0.0.1" && host != "10.0.2.2"
    }
}
