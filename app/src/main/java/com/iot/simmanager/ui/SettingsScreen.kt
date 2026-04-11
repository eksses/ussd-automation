package com.iot.simmanager.ui

import android.Manifest
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.hilt.navigation.compose.hiltViewModel
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.iot.simmanager.data.local.SettingsManager
import com.iot.simmanager.data.remote.WebSocketClient
import com.iot.simmanager.utils.AppLogger
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import javax.inject.Inject

@HiltViewModel
class SettingsViewModel @Inject constructor(
    private val settingsManager: SettingsManager,
    private val webSocketClient: WebSocketClient,
    private val appLogger: AppLogger
) : ViewModel() {

    val backendUrlFlow = settingsManager.backendUrlFlow
    val authTokenFlow = settingsManager.authTokenFlow
    val serviceEnabledFlow = settingsManager.serviceEnabledFlow
    val enableDebugLogsFlow = settingsManager.enableDebugLogsFlow
    val executionMethodFlow = settingsManager.executionMethodFlow
    
    val connectionState = webSocketClient.connectionState
    val logs = appLogger.logs

    fun updateExecutionMethod(method: String) = viewModelScope.launch {
        settingsManager.setExecutionMethod(method)
    }

    fun updateBackendUrl(url: String) = viewModelScope.launch {
        settingsManager.saveBackendUrl(url)
    }

    fun updateAuthToken(token: String) = viewModelScope.launch {
        settingsManager.saveAuthToken(token)
    }

    fun toggleServiceEnabled(enabled: Boolean) = viewModelScope.launch {
        settingsManager.setServiceEnabled(enabled)
    }

    fun toggleDebugLogs(enabled: Boolean) = viewModelScope.launch {
        settingsManager.setEnableDebugLogs(enabled)
        appLogger.isLoggingEnabled = enabled
    }

    fun clearLogs() {
        appLogger.clear()
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SettingsScreen(
    viewModel: SettingsViewModel = hiltViewModel(),
    onStartService: () -> Unit
) {
    val context = LocalContext.current
    val backendUrl by viewModel.backendUrlFlow.collectAsState(initial = "wss://localhost/ws")
    val authToken by viewModel.authTokenFlow.collectAsState(initial = "")
    val isServiceEnabled by viewModel.serviceEnabledFlow.collectAsState(initial = true)
    val isLoggingEnabled by viewModel.enableDebugLogsFlow.collectAsState(initial = true)
    val isConnected by viewModel.connectionState.collectAsState()
    val logs by viewModel.logs.collectAsState()

    var permissionsGranted by remember { mutableStateOf(false) }

    val permissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { results ->
        permissionsGranted = results.values.all { it }
    }

    LaunchedEffect(Unit) {
        val permissions = mutableListOf(
            Manifest.permission.CALL_PHONE,
            Manifest.permission.READ_PHONE_STATE,
            Manifest.permission.RECEIVE_SMS,
            Manifest.permission.READ_SMS
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            permissions.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        permissionLauncher.launch(permissions.toTypedArray())
    }

    Scaffold(
        topBar = { TopAppBar(title = { Text("IoT SIM Manager Configuration") }) }
    ) { padding ->
        Column(
            modifier = Modifier
                .padding(padding)
                .padding(16.dp)
                .fillMaxSize(),
            verticalArrangement = Arrangement.spacedBy(16.dp)
        ) {
            // Status Banner
            Row(
                modifier = Modifier.fillMaxWidth().background(if (isConnected) Color(0xFF388E3C) else Color(0xFFD32F2F)).padding(12.dp),
                horizontalArrangement = Arrangement.Center
            ) {
                Text(
                    text = if (isConnected) "WebSocket Connected" else "WebSocket Disconnected",
                    color = Color.White
                )
            }

            if (!permissionsGranted) {
                Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.errorContainer)) {
                    Text("Crucial permissions are missing. App will not function.", modifier = Modifier.padding(16.dp))
                }
            } else {
                // Dynamically fetch SIM hardware when permissions are granted
                var simCards by remember { mutableStateOf<List<String>>(emptyList()) }
                LaunchedEffect(Unit) {
                    try {
                        val subManager = context.getSystemService(android.content.Context.TELEPHONY_SUBSCRIPTION_SERVICE) as android.telephony.SubscriptionManager
                        val subs = subManager.activeSubscriptionInfoList
                        simCards = subs?.map { "SIM ${it.simSlotIndex}: ${it.carrierName}" } ?: emptyList()
                    } catch (e: SecurityException) {
                        simCards = listOf("Permission denied reading SIM array")
                    }
                }
                
                Card(modifier = Modifier.fillMaxWidth(), colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceVariant)) {
                    Column(modifier = Modifier.padding(12.dp)) {
                        Text("Hardware Detected:", style = MaterialTheme.typography.labelSmall)
                        if (simCards.isEmpty()) {
                            Text("No SIM hardware found or single SIM device.", color = Color.Gray, style = MaterialTheme.typography.bodySmall)
                        } else {
                            simCards.forEach { simName ->
                                Text("✅ $simName", color = Color(0xFF64FFDA), style = MaterialTheme.typography.bodyMedium)
                            }
                        }
                    }
                }
            }

            OutlinedTextField(
                value = backendUrl,
                onValueChange = { viewModel.updateBackendUrl(it) },
                label = { Text("Backend WebSocket URL") },
                modifier = Modifier.fillMaxWidth()
            )

            OutlinedTextField(
                value = authToken,
                onValueChange = { viewModel.updateAuthToken(it) },
                label = { Text("Authentication Token") },
                modifier = Modifier.fillMaxWidth()
            )

            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Text("Enable Background Logs")
                Switch(checked = isLoggingEnabled, onCheckedChange = { viewModel.toggleDebugLogs(it) })
            }

            val executionMethod by viewModel.executionMethodFlow.collectAsState(initial = "TELEPHONY")
            Row(
                modifier = Modifier.fillMaxWidth(), 
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text("Execution Engine")
                    Text(
                        if (executionMethod == "TELEPHONY") "Silent API (Fast)" else "Accessibility Bot (Deep)",
                        style = MaterialTheme.typography.bodySmall, color = Color.Gray
                    )
                }
                Switch(
                    checked = executionMethod == "ACCESSIBILITY",
                    onCheckedChange = { 
                        viewModel.updateExecutionMethod(if (it) "ACCESSIBILITY" else "TELEPHONY") 
                    }
                )
            }

            Button(
                onClick = onStartService,
                enabled = permissionsGranted,
                modifier = Modifier.fillMaxWidth()
            ) {
                Text(if (permissionsGranted) "Start Foreground Engine" else "Grant Permissions First")
            }

            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(onClick = {
                    context.startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
                }, modifier = Modifier.weight(1f)) {
                    Text("Battery Config")
                }
                Button(onClick = {
                    context.startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
                }, modifier = Modifier.weight(1f)) {
                    Text("A11y Config")
                }
            }

            // In-App Console
            Text("Console Log", style = MaterialTheme.typography.titleMedium)
            
            val listState = rememberLazyListState()
            LaunchedEffect(logs.size) {
                if (logs.isNotEmpty()) {
                    listState.animateScrollToItem(logs.size - 1)
                }
            }

            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f)
                    .background(Color.Black)
                    .padding(8.dp)
            ) {
                LazyColumn(state = listState) {
                    items(logs) { logMsg ->
                        Text(text = logMsg, color = Color.Green, style = MaterialTheme.typography.bodySmall)
                    }
                }
            }
        }
    }
}
