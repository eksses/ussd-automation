package com.iot.simmanager.ui

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.hilt.navigation.compose.hiltViewModel
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.iot.simmanager.data.local.SettingsManager
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.launch
import javax.inject.Inject

@HiltViewModel
class SettingsViewModel @Inject constructor(
    private val settingsManager: SettingsManager
) : ViewModel() {

    val backendUrlFlow = settingsManager.backendUrlFlow
    val authTokenFlow = settingsManager.authTokenFlow
    val serviceEnabledFlow = settingsManager.serviceEnabledFlow

    fun updateBackendUrl(url: String) = viewModelScope.launch {
        settingsManager.saveBackendUrl(url)
    }

    fun updateAuthToken(token: String) = viewModelScope.launch {
        settingsManager.saveAuthToken(token)
    }

    fun toggleServiceEnabled(enabled: Boolean) = viewModelScope.launch {
        settingsManager.setServiceEnabled(enabled)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SettingsScreen(
    viewModel: SettingsViewModel = hiltViewModel(),
    onStartService: () -> Unit
) {
    val backendUrl by viewModel.backendUrlFlow.collectAsState(initial = "wss://example.com/ws")
    val authToken by viewModel.authTokenFlow.collectAsState(initial = "")
    val isServiceEnabled by viewModel.serviceEnabledFlow.collectAsState(initial = true)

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
                Text("Enable Background Service")
                Switch(checked = isServiceEnabled, onCheckedChange = { viewModel.toggleServiceEnabled(it) })
            }

            Button(
                onClick = onStartService,
                modifier = Modifier.fillMaxWidth()
            ) {
                Text("Start Service Now")
            }
        }
    }
}
