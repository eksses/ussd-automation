package com.iot.simmanager.data.local

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.*
import androidx.datastore.preferences.preferencesDataStore
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.map

val Context.dataStore: DataStore<Preferences> by preferencesDataStore(name = "settings")

class SettingsManager(private val context: Context) {

    companion object {
        val BACKEND_URL = stringPreferencesKey("backend_url")
        val AUTH_TOKEN = stringPreferencesKey("auth_token")
        val EXECUTION_METHOD = stringPreferencesKey("execution_method") // "TELEPHONY" or "ACCESSIBILITY"
        val SERVICE_ENABLED = booleanPreferencesKey("service_enabled")
        val WEBSOCKET_FALLBACK = booleanPreferencesKey("websocket_fallback")
        val ENABLE_DEBUG_LOGS = booleanPreferencesKey("enable_debug_logs")
    }

    val backendUrlFlow: Flow<String> = context.dataStore.data.map { it[BACKEND_URL] ?: "ws://192.168.1.105:3000/ws" }
    val authTokenFlow: Flow<String> = context.dataStore.data.map { it[AUTH_TOKEN] ?: "" }
    val executionMethodFlow: Flow<String> = context.dataStore.data.map { it[EXECUTION_METHOD] ?: "ACCESSIBILITY" }
    val serviceEnabledFlow: Flow<Boolean> = context.dataStore.data.map { it[SERVICE_ENABLED] ?: true }
    val websocketFallbackFlow: Flow<Boolean> = context.dataStore.data.map { it[WEBSOCKET_FALLBACK] ?: true }
    val enableDebugLogsFlow: Flow<Boolean> = context.dataStore.data.map { it[ENABLE_DEBUG_LOGS] ?: true }

    suspend fun saveBackendUrl(url: String) {
        context.dataStore.edit { it[BACKEND_URL] = url }
    }

    suspend fun saveAuthToken(token: String) {
        context.dataStore.edit { it[AUTH_TOKEN] = token }
    }

    suspend fun setExecutionMethod(method: String) {
        context.dataStore.edit { it[EXECUTION_METHOD] = method }
    }

    suspend fun setServiceEnabled(enabled: Boolean) {
        context.dataStore.edit { it[SERVICE_ENABLED] = enabled }
    }
    
    suspend fun setWebsocketFallback(enabled: Boolean) {
        context.dataStore.edit { it[WEBSOCKET_FALLBACK] = enabled }
    }

    suspend fun setEnableDebugLogs(enabled: Boolean) {
        context.dataStore.edit { it[ENABLE_DEBUG_LOGS] = enabled }
    }
}
