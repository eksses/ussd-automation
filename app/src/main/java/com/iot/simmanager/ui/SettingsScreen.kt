package com.iot.simmanager.ui

import android.Manifest
import android.content.Intent
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.*
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.hilt.navigation.compose.hiltViewModel
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.iot.simmanager.data.local.SettingsManager
import com.iot.simmanager.data.remote.WebSocketClient
import com.iot.simmanager.utils.AppLogger
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.launch
import javax.inject.Inject

// ─────────────────────────────────────────────────────────────────────────────
//  Design tokens
// ─────────────────────────────────────────────────────────────────────────────
private val BgDark     = Color(0xFF0A0C10)
private val Surface    = Color(0xFF111318)
private val Surface2   = Color(0xFF181C24)
private val BorderCol  = Color(0xFF1E2330)
private val Teal       = Color(0xFF00D4AA)
private val TealDim    = Color(0x2200D4AA)
private val BlueFg     = Color(0xFF4D9FFF)
private val AmberFg    = Color(0xFFF59E0B)
private val RedFg      = Color(0xFFF43F5E)
private val GreenFg    = Color(0xFF22C55E)
private val TextDim    = Color(0xFF718096)
private val TextMuted  = Color(0xFF4A5568)

// ─────────────────────────────────────────────────────────────────────────────
//  ViewModel
// ─────────────────────────────────────────────────────────────────────────────
@HiltViewModel
class AppViewModel @Inject constructor(
    private val settingsManager: SettingsManager,
    private val webSocketClient: WebSocketClient,
    private val appLogger: AppLogger
) : ViewModel() {

    val backendUrl       = settingsManager.backendUrlFlow
    val authToken        = settingsManager.authTokenFlow
    val serviceEnabled   = settingsManager.serviceEnabledFlow
    val debugLogs        = settingsManager.enableDebugLogsFlow
    val executionMethod  = settingsManager.executionMethodFlow
    val screenAlwaysOn   = settingsManager.screenAlwaysOnFlow
    val gracePeriodMs    = settingsManager.gracePeriodMsFlow
    val stepCooldownMs   = settingsManager.stepCooldownMsFlow
    val stepInputDelayMs = settingsManager.stepInputDelayMsFlow
    val tier1TimeoutMs   = settingsManager.tier1TimeoutMsFlow
    val tier2TimeoutMs   = settingsManager.tier2TimeoutMsFlow
    val loadingPhrases   = settingsManager.loadingPhrasesFlow
    val connectionState  = webSocketClient.connectionState
    val logs             = appLogger.logs

    fun save(block: suspend SettingsManager.() -> Unit) = viewModelScope.launch { block(settingsManager) }
    fun clearLogs() = appLogger.clear()
    fun toggleDebugLogs(on: Boolean) = viewModelScope.launch {
        settingsManager.setEnableDebugLogs(on)
        appLogger.isLoggingEnabled = on
    }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Entry Screen (multi-tab)
// ─────────────────────────────────────────────────────────────────────────────
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SettingsScreen(
    viewModel: AppViewModel = hiltViewModel(),
    onStartService: () -> Unit
) {
    val context = LocalContext.current
    val isConnected by viewModel.connectionState.collectAsState()
    var selectedTab by remember { mutableIntStateOf(0) }
    var permissionsGranted by remember { mutableStateOf(false) }

    val permissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { results -> permissionsGranted = results.values.all { it } }

    LaunchedEffect(Unit) {
        val perms = mutableListOf(
            Manifest.permission.CALL_PHONE, Manifest.permission.READ_PHONE_STATE,
            Manifest.permission.RECEIVE_SMS, Manifest.permission.READ_SMS
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU)
            perms.add(Manifest.permission.POST_NOTIFICATIONS)
        permissionLauncher.launch(perms.toTypedArray())
    }

    Scaffold(
        containerColor = BgDark,
        topBar = {
            Surface(color = Surface, shadowElevation = 0.dp, tonalElevation = 0.dp) {
                Column {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 14.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text("IoT SIM Manager", fontWeight = FontWeight.Bold, fontSize = 18.sp, color = Teal)
                            Text("Command & Configuration", fontSize = 11.sp, color = TextDim)
                        }
                        // Connection indicator
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp)
                        ) {
                            Box(
                                modifier = Modifier.size(8.dp).clip(CircleShape)
                                    .background(if (isConnected) GreenFg else RedFg)
                            )
                            Text(
                                if (isConnected) "Connected" else "Disconnected",
                                fontSize = 12.sp,
                                color = if (isConnected) GreenFg else RedFg,
                                fontWeight = FontWeight.Medium
                            )
                        }
                    }
                    // Tab row
                    ScrollableTabRow(
                        selectedTabIndex = selectedTab,
                        containerColor = Surface,
                        contentColor = Teal,
                        edgePadding = 0.dp,
                        indicator = { tabPositions ->
                            TabRowDefaults.SecondaryIndicator(
                                Modifier.tabIndicatorOffset(tabPositions[selectedTab]),
                                color = Teal, height = 2.dp
                            )
                        },
                        divider = { HorizontalDivider(color = BorderCol) }
                    ) {
                        listOf(
                            Pair(Icons.Default.Dashboard, "Dashboard"),
                            Pair(Icons.Default.Timer, "Timing"),
                            Pair(Icons.Default.Settings, "Connection"),
                            Pair(Icons.Default.Terminal, "Console")
                        ).forEachIndexed { i, (icon, label) ->
                            Tab(
                                selected = selectedTab == i,
                                onClick = { selectedTab = i },
                                selectedContentColor = Teal,
                                unselectedContentColor = TextDim
                            ) {
                                Row(
                                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp)
                                ) {
                                    Icon(icon, null, modifier = Modifier.size(15.dp))
                                    Text(label, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                                }
                            }
                        }
                    }
                }
            }
        },
        bottomBar = {
            // Persistent start/stop button
            Surface(color = Surface, tonalElevation = 0.dp) {
                HorizontalDivider(color = BorderCol)
                Row(
                    modifier = Modifier.fillMaxWidth().padding(12.dp),
                    horizontalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    Button(
                        onClick = onStartService,
                        enabled = permissionsGranted,
                        modifier = Modifier.weight(1f),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = if (permissionsGranted) Teal else TextMuted,
                            contentColor = BgDark
                        ),
                        shape = RoundedCornerShape(8.dp)
                    ) {
                        Icon(Icons.Default.PlayArrow, null, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.width(6.dp))
                        Text(if (permissionsGranted) "Start Engine" else "Grant Permissions", fontWeight = FontWeight.Bold)
                    }
                    OutlinedButton(
                        onClick = { context.startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)) },
                        border = BorderStroke(1.dp, BorderCol),
                        shape = RoundedCornerShape(8.dp),
                        colors = ButtonDefaults.outlinedButtonColors(contentColor = TextDim)
                    ) {
                        Text("A11y", fontSize = 12.sp)
                    }
                }
            }
        }
    ) { padding ->
        Box(modifier = Modifier.padding(padding)) {
            when (selectedTab) {
                0 -> DashboardTab(viewModel, context, permissionsGranted)
                1 -> TimingTab(viewModel)
                2 -> ConnectionTab(viewModel)
                3 -> ConsoleTab(viewModel)
            }
        }
    }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Tab 0 — Dashboard
// ─────────────────────────────────────────────────────────────────────────────
@Composable
fun DashboardTab(viewModel: AppViewModel, context: android.content.Context, permsGranted: Boolean) {
    val isConnected by viewModel.connectionState.collectAsState()
    val screenOn by viewModel.screenAlwaysOn.collectAsState(initial = true)
    val debugOn by viewModel.debugLogs.collectAsState(initial = true)
    val method by viewModel.executionMethod.collectAsState(initial = "ACCESSIBILITY")

    Column(
        modifier = Modifier.fillMaxSize().verticalScroll(rememberScrollState())
            .padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {

        // Status cards grid
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.fillMaxWidth()) {
            StatusCard(Modifier.weight(1f), "WebSocket", if (isConnected) "Connected" else "Offline",
                if (isConnected) GreenFg else RedFg, Icons.Default.Wifi)
            StatusCard(Modifier.weight(1f), "Permissions", if (permsGranted) "Granted" else "Missing",
                if (permsGranted) GreenFg else AmberFg, Icons.Default.Security)
        }

        // SIM Hardware
        CardSection("📱 SIM Hardware") {
            SimHardwareContent(context)
        }

        // Quick toggles
        CardSection("⚡ Quick Toggles") {
            QuickToggle("Screen Always On", "Keeps display lit while service runs", screenOn) {
                viewModel.save { setScreenAlwaysOn(it) }
            }
            HorizontalDivider(color = BorderCol, modifier = Modifier.padding(vertical = 6.dp))
            QuickToggle("Debug Logging", "Record all internal events to console", debugOn) {
                viewModel.toggleDebugLogs(it)
            }
            HorizontalDivider(color = BorderCol, modifier = Modifier.padding(vertical = 6.dp))
            QuickToggle(
                "Execution Engine",
                if (method == "ACCESSIBILITY") "Accessibility (recommended — works on all carriers)" else "Silent Telephony API only",
                method == "ACCESSIBILITY"
            ) { on -> viewModel.save { setExecutionMethod(if (on) "ACCESSIBILITY" else "TELEPHONY") } }
        }

        // Quick links
        CardSection("🔧 System Settings") {
            BtnRow("Battery Optimization") {
                context.startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
            }
            Spacer(Modifier.height(8.dp))
            BtnRow("Accessibility Services") {
                context.startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
            }
        }
    }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Tab 1 — Timing Controls
// ─────────────────────────────────────────────────────────────────────────────
@Composable
fun TimingTab(viewModel: AppViewModel) {
    val grace   by viewModel.gracePeriodMs.collectAsState(initial = 3500L)
    val cool    by viewModel.stepCooldownMs.collectAsState(initial = 2000L)
    val delay   by viewModel.stepInputDelayMs.collectAsState(initial = 300L)
    val tier1   by viewModel.tier1TimeoutMs.collectAsState(initial = 15000L)
    val tier2   by viewModel.tier2TimeoutMs.collectAsState(initial = 30000L)
    val phrases by viewModel.loadingPhrases.collectAsState(initial = "")

    Column(
        modifier = Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        InfoBanner("Changes apply to the next USSD command. No recompile needed.")

        CardSection("🛡️ Ghost Input Prevention") {
            TimingField(
                label = "Grace Period",
                value = grace,
                unit = "ms",
                description = "How long to ignore all accessibility events after the dialer opens. Prevents entering steps into the in-call screen before your USSD dialog appears.",
                min = 500, max = 10000, step = 500
            ) { viewModel.save { setGracePeriodMs(it) } }

            Spacer(Modifier.height(12.dp))

            TimingField(
                label = "Step Cooldown",
                value = cool,
                unit = "ms",
                description = "Blocks all events after each step is entered. Prevents the same step from being re-sent while the dialog animates to its next state.",
                min = 500, max = 8000, step = 250
            ) { viewModel.save { setStepCooldownMs(it) } }
        }

        CardSection("⌨️ Input Timing") {
            TimingField(
                label = "Input → Send Delay",
                value = delay,
                unit = "ms",
                description = "Wait time between typing a step value and tapping the Send button. Gives the keyboard/input field time to register the text.",
                min = 100, max = 2000, step = 100
            ) { viewModel.save { setStepInputDelayMs(it) } }
        }

        CardSection("⏱️ Timeouts") {
            TimingField(
                label = "Tier 1 Timeout (Silent API)",
                value = tier1,
                unit = "ms",
                description = "Max time to wait for TelephonyManager.sendUssdRequest() callback before escalating to Tier 2.",
                min = 5000, max = 30000, step = 1000
            ) { viewModel.save { setTier1TimeoutMs(it) } }

            Spacer(Modifier.height(12.dp))

            TimingField(
                label = "Tier 2 Timeout (Visible Dialer)",
                value = tier2,
                unit = "ms",
                description = "Max time to wait for Accessibility Service capture after the dialer opens. Tier 3 force-scan runs after this.",
                min = 10000, max = 60000, step = 5000
            ) { viewModel.save { setTier2TimeoutMs(it) } }
        }

        CardSection("🚫 Loading Screen Filter") {
            Text("Comma-separated phrases that identify a carrier loading screen (not the real menu). Matching screens are skipped to prevent premature response capture.", fontSize = 11.sp, color = TextDim, lineHeight = 16.sp)
            Spacer(Modifier.height(8.dp))
            var phraseText by remember(phrases) { mutableStateOf(phrases) }
            OutlinedTextField(
                value = phraseText,
                onValueChange = { phraseText = it },
                label = { Text("Loading Screen Phrases") },
                modifier = Modifier.fillMaxWidth(),
                colors = appFieldColors(),
                minLines = 2
            )
            Spacer(Modifier.height(6.dp))
            Button(
                onClick = { viewModel.save { setLoadingPhrases(phraseText) } },
                colors = ButtonDefaults.buttonColors(containerColor = Teal, contentColor = BgDark),
                shape = RoundedCornerShape(6.dp),
                modifier = Modifier.fillMaxWidth()
            ) { Text("Save Phrases", fontWeight = FontWeight.Bold) }

            Spacer(Modifier.height(8.dp))
            OutlinedButton(
                onClick = {
                    phraseText = "Running USSD code,Please wait,Connecting,Dialing,Processing"
                    viewModel.save { setLoadingPhrases(phraseText) }
                },
                border = BorderStroke(1.dp, BorderCol),
                shape = RoundedCornerShape(6.dp),
                modifier = Modifier.fillMaxWidth(),
                colors = ButtonDefaults.outlinedButtonColors(contentColor = TextDim)
            ) { Text("↺ Reset to Defaults") }
        }
    }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Tab 2 — Connection
// ─────────────────────────────────────────────────────────────────────────────
@Composable
fun ConnectionTab(viewModel: AppViewModel) {
    val url   by viewModel.backendUrl.collectAsState(initial = "")
    val token by viewModel.authToken.collectAsState(initial = "")
    var urlText   by remember(url)   { mutableStateOf(url)   }
    var tokenText by remember(token) { mutableStateOf(token) }
    var saved by remember { mutableStateOf(false) }

    Column(
        modifier = Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        CardSection("🌐 Backend Server") {
            Text("WebSocket URL", fontSize = 11.sp, color = TextDim)
            Spacer(Modifier.height(4.dp))
            OutlinedTextField(
                value = urlText,
                onValueChange = { urlText = it; saved = false },
                label = { Text("ws://IP:3000/ws") },
                modifier = Modifier.fillMaxWidth(),
                colors = appFieldColors(),
                singleLine = true
            )
            Spacer(Modifier.height(10.dp))
            Text("Auth Token", fontSize = 11.sp, color = TextDim)
            Spacer(Modifier.height(4.dp))
            OutlinedTextField(
                value = tokenText,
                onValueChange = { tokenText = it; saved = false },
                label = { Text("Leave blank if none") },
                modifier = Modifier.fillMaxWidth(),
                colors = appFieldColors(),
                singleLine = true
            )
            Spacer(Modifier.height(12.dp))
            Button(
                onClick = {
                    viewModel.save { saveBackendUrl(urlText); saveAuthToken(tokenText) }
                    saved = true
                },
                colors = ButtonDefaults.buttonColors(containerColor = if (saved) GreenFg else Teal, contentColor = BgDark),
                shape = RoundedCornerShape(8.dp), modifier = Modifier.fillMaxWidth()
            ) {
                Icon(if (saved) Icons.Default.Check else Icons.Default.Save, null, modifier = Modifier.size(16.dp))
                Spacer(Modifier.width(6.dp))
                Text(if (saved) "Saved!" else "Save Connection Settings", fontWeight = FontWeight.Bold)
            }
        }

        CardSection("ℹ️ Quick IPs") {
            Text("Reconnect the device after changing the URL.", fontSize = 11.sp, color = TextDim)
            Spacer(Modifier.height(8.dp))
            Text("• Local WiFi: ws://192.168.x.x:3000/ws", fontSize = 11.sp, color = TextMuted, fontFamily = FontFamily.Monospace)
            Text("• Tailscale:  ws://100.x.x.x:3000/ws", fontSize = 11.sp, color = TextMuted, fontFamily = FontFamily.Monospace)
        }
    }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Tab 3 — Console Log
// ─────────────────────────────────────────────────────────────────────────────
@Composable
fun ConsoleTab(viewModel: AppViewModel) {
    val logs by viewModel.logs.collectAsState()
    val listState = rememberLazyListState()
    LaunchedEffect(logs.size) { if (logs.isNotEmpty()) listState.animateScrollToItem(0) }

    Column(modifier = Modifier.fillMaxSize()) {
        Row(
            modifier = Modifier.fillMaxWidth().background(Surface).padding(horizontal = 16.dp, vertical = 8.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically
        ) {
            Text("${logs.size} entries", fontSize = 11.sp, color = TextDim)
            TextButton(onClick = { viewModel.clearLogs() }, contentPadding = PaddingValues(4.dp)) {
                Icon(Icons.Default.Delete, null, modifier = Modifier.size(14.dp), tint = RedFg)
                Spacer(Modifier.width(4.dp))
                Text("Clear", fontSize = 11.sp, color = RedFg)
            }
        }
        HorizontalDivider(color = BorderCol)
        Box(modifier = Modifier.fillMaxSize().background(Color(0xFF060809))) {
            if (logs.isEmpty()) {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Text("No logs yet — start the engine", color = TextMuted, fontSize = 12.sp)
                }
            } else {
                LazyColumn(state = listState, reverseLayout = true, modifier = Modifier.fillMaxSize().padding(8.dp)) {
                    items(logs.reversed()) { log ->
                        val color = when {
                            log.contains("✅") || log.contains("success", true) -> Teal
                            log.contains("❌") || log.contains("error", true) || log.contains("fail", true) -> RedFg
                            log.contains("⚠️") || log.contains("warn", true) -> AmberFg
                            log.contains("💓") -> GreenFg
                            else -> Color(0xFF8A9BB0)
                        }
                        Text(log, color = color, fontSize = 10.sp, fontFamily = FontFamily.Monospace,
                            lineHeight = 15.sp, modifier = Modifier.padding(bottom = 2.dp))
                    }
                }
            }
        }
    }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Reusable components
// ─────────────────────────────────────────────────────────────────────────────

@Composable
fun CardSection(title: String, content: @Composable ColumnScope.() -> Unit) {
    Surface(color = Surface, shape = RoundedCornerShape(10.dp), tonalElevation = 0.dp,
        border = BorderStroke(1.dp, BorderCol)) {
        Column(modifier = Modifier.fillMaxWidth().padding(14.dp)) {
            Text(title, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Color.White, modifier = Modifier.padding(bottom = 12.dp))
            content()
        }
    }
}

@Composable
fun StatusCard(modifier: Modifier, label: String, value: String, color: Color, icon: ImageVector) {
    Surface(modifier = modifier, color = Surface, shape = RoundedCornerShape(10.dp), border = BorderStroke(1.dp, BorderCol)) {
        Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Icon(icon, null, tint = color, modifier = Modifier.size(18.dp))
            Text(label, fontSize = 10.sp, color = TextDim)
            Text(value, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = color)
        }
    }
}

@Composable
fun QuickToggle(title: String, sub: String, checked: Boolean, onToggle: (Boolean) -> Unit) {
    Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Column(modifier = Modifier.weight(1f)) {
            Text(title, fontSize = 13.sp, color = Color.White, fontWeight = FontWeight.Medium)
            Text(sub, fontSize = 10.sp, color = TextDim, lineHeight = 14.sp, modifier = Modifier.padding(top = 2.dp))
        }
        Switch(
            checked = checked, onCheckedChange = onToggle,
            colors = SwitchDefaults.colors(checkedThumbColor = BgDark, checkedTrackColor = Teal,
                uncheckedThumbColor = TextDim, uncheckedTrackColor = Surface2)
        )
    }
}

@Composable
fun TimingField(label: String, value: Long, unit: String, description: String, min: Long, max: Long, step: Long, onSave: (Long) -> Unit) {
    var text by remember(value) { mutableStateOf(value.toString()) }
    val parsed = text.toLongOrNull()?.coerceIn(min, max) ?: value

    Text(label, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Color.White)
    Text(description, fontSize = 10.sp, color = TextDim, lineHeight = 14.sp, modifier = Modifier.padding(top = 2.dp, bottom = 8.dp))

    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedTextField(
            value = text,
            onValueChange = { text = it.filter(Char::isDigit) },
            modifier = Modifier.weight(1f),
            singleLine = true,
            suffix = { Text(unit, color = TextDim, fontSize = 11.sp) },
            colors = appFieldColors()
        )
        IconButton(
            onClick = { text = (parsed - step).coerceAtLeast(min).toString() },
            modifier = Modifier.size(36.dp).background(Surface2, RoundedCornerShape(6.dp))
        ) { Text("−", color = Color.White, fontWeight = FontWeight.Bold) }
        IconButton(
            onClick = { text = (parsed + step).coerceAtMost(max).toString() },
            modifier = Modifier.size(36.dp).background(Surface2, RoundedCornerShape(6.dp))
        ) { Text("+", color = Color.White, fontWeight = FontWeight.Bold) }
        Button(
            onClick = { onSave(parsed) },
            colors = ButtonDefaults.buttonColors(containerColor = Teal, contentColor = BgDark),
            shape = RoundedCornerShape(6.dp), contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp)
        ) { Text("Set", fontWeight = FontWeight.Bold, fontSize = 12.sp) }
    }

    // Range indicator
    Row(modifier = Modifier.fillMaxWidth().padding(top = 4.dp), horizontalArrangement = Arrangement.SpaceBetween) {
        Text("min $min$unit", fontSize = 9.sp, color = TextMuted)
        val pct = ((parsed - min).toFloat() / (max - min)).coerceIn(0f, 1f)
        LinearProgressIndicator(
            progress = { pct },
            modifier = Modifier.weight(1f).padding(horizontal = 8.dp).height(3.dp).clip(RoundedCornerShape(2.dp)),
            color = Teal, trackColor = BorderCol
        )
        Text("max $max$unit", fontSize = 9.sp, color = TextMuted)
    }
}

@Composable
fun BtnRow(label: String, onClick: () -> Unit) {
    OutlinedButton(
        onClick = onClick, modifier = Modifier.fillMaxWidth(),
        border = BorderStroke(1.dp, BorderCol), shape = RoundedCornerShape(8.dp),
        colors = ButtonDefaults.outlinedButtonColors(contentColor = Color.White)
    ) {
        Text(label, fontSize = 13.sp)
        Spacer(Modifier.weight(1f))
        Icon(Icons.Default.OpenInNew, null, modifier = Modifier.size(14.dp), tint = TextDim)
    }
}

@Composable
fun InfoBanner(text: String) {
    Row(
        modifier = Modifier.fillMaxWidth().background(TealDim, RoundedCornerShape(8.dp))
            .padding(10.dp), verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        Icon(Icons.Default.Info, null, tint = Teal, modifier = Modifier.size(16.dp))
        Text(text, fontSize = 11.sp, color = Teal, lineHeight = 16.sp)
    }
}

@Composable
fun SimHardwareContent(context: android.content.Context) {
    var simCards by remember { mutableStateOf<List<String>>(emptyList()) }
    LaunchedEffect(Unit) {
        try {
            val sm = context.getSystemService(android.content.Context.TELEPHONY_SUBSCRIPTION_SERVICE)
                    as android.telephony.SubscriptionManager
            simCards = sm.activeSubscriptionInfoList?.map { "SIM ${it.simSlotIndex}: ${it.carrierName}" } ?: emptyList()
        } catch (_: SecurityException) { simCards = listOf("Permission denied") }
    }
    if (simCards.isEmpty()) {
        Text("No SIM detected or single-SIM device.", fontSize = 12.sp, color = TextDim)
    } else {
        simCards.forEach { sim ->
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier.padding(vertical = 3.dp)) {
                Box(Modifier.size(7.dp).clip(CircleShape).background(Teal))
                Text(sim, fontSize = 12.sp, color = Color.White)
            }
        }
    }
}

@Composable
fun appFieldColors() = OutlinedTextFieldDefaults.colors(
    focusedBorderColor = Teal, unfocusedBorderColor = BorderCol,
    focusedLabelColor = Teal, unfocusedLabelColor = TextDim,
    focusedTextColor = Color.White, unfocusedTextColor = Color.White,
    cursorColor = Teal, unfocusedContainerColor = Surface2, focusedContainerColor = Surface2
)

// Alias so MainActivity still compiles with the renamed VM
typealias SettingsViewModel = AppViewModel
