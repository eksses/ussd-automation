package com.iot.simmanager.ui

import android.Manifest
import android.content.Intent
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.AccessibilityNew
import androidx.compose.material.icons.rounded.BatteryChargingFull
import androidx.compose.material.icons.rounded.BatteryStd
import androidx.compose.material.icons.rounded.BugReport
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.ChevronRight
import androidx.compose.material.icons.rounded.ContentPaste
import androidx.compose.material.icons.rounded.Home
import androidx.compose.material.icons.rounded.Layers
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.LockOpen
import androidx.compose.material.icons.rounded.Notifications
import androidx.compose.material.icons.rounded.Phone
import androidx.compose.material.icons.rounded.PlayArrow
import androidx.compose.material.icons.rounded.PowerSettingsNew
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.DeleteOutline
import androidx.compose.material.icons.rounded.Settings
import androidx.compose.material.icons.rounded.SimCard
import androidx.compose.material.icons.rounded.Sms
import androidx.compose.material.icons.rounded.Stop
import androidx.compose.material.icons.rounded.Sync
import androidx.compose.material.icons.rounded.Wifi
import androidx.compose.material.icons.rounded.WifiOff
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.view.WindowCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.lifecycleScope
import com.iot.simmanager.data.local.SettingsManager
import com.iot.simmanager.data.local.UssdResultDao
import com.iot.simmanager.data.local.UssdResultEntity
import com.iot.simmanager.data.remote.GatewayUrlResolver
import com.iot.simmanager.data.remote.HttpGatewayClient
import com.iot.simmanager.service.BackgroundUssdService
import com.iot.simmanager.utils.DeviceTelemetry
import com.iot.simmanager.utils.SetupLinkData
import dagger.hilt.android.AndroidEntryPoint
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import javax.inject.Inject

private val PageBg = Color(0xFFF4F6F8)
private val CardBg = Color(0xFFFFFFFF)
private val Hairline = Color(0xFFE2E8F0)
private val PrimaryInk = Color(0xFF0F172A)
private val SubtleInk = Color(0xFF64748B)
private val Emerald = Color(0xFF059669)
private val Amber = Color(0xFFD97706)
private val Rose = Color(0xFFDC2626)

private enum class AppRoute { HOME, SMS, SETTINGS, LOGS }

@AndroidEntryPoint
class MainActivity : ComponentActivity() {

    @Inject lateinit var settingsManager: SettingsManager
    @Inject lateinit var httpClient: HttpGatewayClient
    @Inject lateinit var ussdResultDao: UssdResultDao
    @Inject lateinit var repository: com.iot.simmanager.domain.repository.UssdRepository

    private val pendingSetupLink = mutableStateOf<SetupLinkData?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        handleSetupIntent(intent)

        setContent {
            MaterialTheme(
                colorScheme = lightColorScheme(
                    primary = PrimaryInk,
                    background = PageBg,
                    surface = CardBg,
                    onBackground = PrimaryInk,
                    onSurface = PrimaryInk
                )
            ) {
                var route by remember { mutableStateOf(AppRoute.HOME) }
                var logsReturnRoute by remember { mutableStateOf(AppRoute.SETTINGS) }
                val pending = pendingSetupLink.value

                BackHandler(enabled = route != AppRoute.HOME) {
                    route = if (route == AppRoute.LOGS) logsReturnRoute else AppRoute.HOME
                }

                when (route) {
                    AppRoute.SETTINGS -> SettingsScreen(
                        settingsManager = settingsManager,
                        httpClient = httpClient,
                        repository = repository,
                        onBack = { route = AppRoute.HOME },
                        onOpenLogs = {
                            logsReturnRoute = AppRoute.SETTINGS
                            route = AppRoute.LOGS
                        }
                    )
                    AppRoute.SMS -> SmsInboxScreen(
                        onBack = { route = AppRoute.HOME }
                    )
                    AppRoute.LOGS -> LogsScreen(
                        onBack = { route = logsReturnRoute }
                    )
                    AppRoute.HOME -> HomeScreen(
                        settingsManager = settingsManager,
                        ussdResultDao = ussdResultDao,
                        onOpenSettings = { route = AppRoute.SETTINGS },
                        onOpenSms = { route = AppRoute.SMS },
                        onOpenLogs = {
                            logsReturnRoute = AppRoute.HOME
                            route = AppRoute.LOGS
                        }
                    )
                }

                // C4: Explicit confirmation dialog before overwriting gateway URL/token from deep links
                if (pending != null) {
                    AlertDialog(
                        onDismissRequest = { pendingSetupLink.value = null },
                        title = { Text("Apply Gateway Setup?") },
                        text = {
                            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                Text(
                                    "Only confirm if you scanned or opened this setup link from your own EPA dashboard.",
                                    fontSize = 13.sp,
                                    color = SubtleInk
                                )
                                Text("Server: ${pending.serverUrl}", fontSize = 13.sp, fontFamily = FontFamily.Monospace)
                                if (!pending.deviceId.isNullOrBlank()) {
                                    Text("Device ID: ${pending.deviceId}", fontSize = 13.sp, fontFamily = FontFamily.Monospace)
                                }
                                Text(
                                    "Device token: ${if (pending.deviceToken.isNullOrBlank()) "unchanged" else "included (will replace current token)"}",
                                    fontSize = 12.sp,
                                    color = SubtleInk
                                )
                            }
                        },
                        confirmButton = {
                            Button(onClick = {
                                val data = pending
                                pendingSetupLink.value = null
                                lifecycleScope.launch {
                                    settingsManager.saveQuickSetup(data.serverUrl, data.deviceId, data.deviceToken)
                                    if (BackgroundUssdService.isServiceRunning.value) {
                                        BackgroundUssdService.start(this@MainActivity)
                                    }
                                }
                            }) {
                                Text("Apply Setup")
                            }
                        },
                        dismissButton = {
                            TextButton(onClick = { pendingSetupLink.value = null }) {
                                Text("Cancel")
                            }
                        }
                    )
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleSetupIntent(intent)
    }

    private fun handleSetupIntent(intent: Intent?) {
        val data = intent?.data?.toString() ?: return
        val parsed = DeviceTelemetry.parseSetupCode(data) ?: return
        pendingSetupLink.value = parsed
    }
}

@Composable
private fun HomeScreen(
    settingsManager: SettingsManager,
    ussdResultDao: UssdResultDao,
    onOpenSettings: () -> Unit,
    onOpenSms: () -> Unit,
    onOpenLogs: () -> Unit
) {
    val context = LocalContext.current
    val clipboard = LocalClipboardManager.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val scope = rememberCoroutineScope()

    val config by settingsManager.configFlow.collectAsState(initial = null)
    val isRunning by BackgroundUssdService.isServiceRunning.collectAsState()
    val isOnline by BackgroundUssdService.isOnline.collectAsState()
    val isPaused by BackgroundUssdService.isPaused.collectAsState()
    val activeTransport by BackgroundUssdService.activeTransport.collectAsState()
    val statusText by BackgroundUssdService.statusText.collectAsState()
    val diagnostics by BackgroundUssdService.diagnostics.collectAsState()
    val activeUssd by BackgroundUssdService.activeUssd.collectAsState()
    val smsSyncState by BackgroundUssdService.smsSyncState.collectAsState()
    val recentResults by ussdResultDao.getLatestPerExecution().collectAsState(initial = emptyList())

    var perms by remember { mutableStateOf(PermissionsHelper.snapshot(context)) }
    var sims by remember { mutableStateOf(DeviceTelemetry.collectSims(context)) }
    var battery by remember { mutableStateOf(DeviceTelemetry.readBatterySnapshot(context)) }
    var smsPreview by remember { mutableStateOf<List<PhoneSmsItem>>(emptyList()) }
    var smsTotalCount by remember { mutableStateOf(0) }
    var showChecklist by remember { mutableStateOf(false) }
    var feedback by remember { mutableStateOf<String?>(null) }

    val refreshHw = {
        val snap = PermissionsHelper.snapshot(context)
        perms = snap
        sims = DeviceTelemetry.collectSims(context)
        battery = DeviceTelemetry.readBatterySnapshot(context)
        if (snap.sms) {
            scope.launch {
                val (cnt, latest) = withContext(Dispatchers.IO) {
                    countPhoneInboxSms(context) to readPhoneSmsList(context, maxRows = 3, box = "inbox")
                }
                smsTotalCount = cnt
                smsPreview = latest
            }
        }
    }

    val permLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { refreshHw() }

    LaunchedEffect(Unit) {
        settingsManager.ensureDeviceId()
        refreshHw()
    }

    DisposableEffect(lifecycleOwner) {
        val obs = LifecycleEventObserver { _, ev ->
            if (ev == Lifecycle.Event.ON_RESUME) refreshHw()
        }
        lifecycleOwner.lifecycle.addObserver(obs)
        onDispose { lifecycleOwner.lifecycle.removeObserver(obs) }
    }

    val hasDiagError = isRunning && !isOnline && diagnostics.lastError != null
    val isAuthError = diagnostics.state == "auth_error"
    val statusColor = when {
        isOnline && !isPaused -> Emerald
        isRunning && (isAuthError || diagnostics.state == "error") -> Rose
        isRunning -> Amber
        else -> SubtleInk
    }
    val statusLabel = when {
        isPaused && isRunning -> "Paused"
        isOnline -> if (activeTransport == "http") "Online · Poll" else "Online · WS"
        isRunning && isAuthError ->
            diagnostics.lastHttpCode?.let { "Auth Rejected ($it)" } ?: "Auth Rejected"
        isRunning && diagnostics.state == "error" ->
            diagnostics.lastHttpCode?.let { "Server Error (HTTP $it)" } ?: "Connection Failed"
        isRunning && diagnostics.state == "reconnecting" ->
            "Reconnecting (#${diagnostics.consecutiveErrors.coerceAtLeast(1)})"
        isRunning && statusText.isNotBlank() && statusText != "Stopped" -> statusText
        isRunning -> "Connecting…"
        else -> "Stopped"
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(PageBg)
            .statusBarsPadding()
            .navigationBarsPadding()
    ) {
        // Minimal icon header
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(CardBg)
                .padding(horizontal = 16.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Box(
                modifier = Modifier
                    .size(10.dp)
                    .clip(CircleShape)
                    .background(statusColor)
            )
            Spacer(Modifier.width(10.dp))
            Text("EPA", fontSize = 18.sp, fontWeight = FontWeight.Bold, color = PrimaryInk)
            Spacer(Modifier.width(8.dp))
            Text(
                config?.deviceId.orEmpty().ifBlank { "—" },
                fontSize = 12.sp,
                color = SubtleInk,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
            )
            IconButton(onClick = onOpenSms) {
                Icon(Icons.Rounded.Sms, contentDescription = "SMS Box", tint = SubtleInk)
            }
            IconButton(onClick = onOpenSettings) {
                Icon(Icons.Rounded.Settings, contentDescription = "Setup", tint = PrimaryInk)
            }
        }

        LazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .padding(horizontal = 16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            item { Spacer(Modifier.height(4.dp)) }

            // Primary Start / Stop Card (icon-first, zero clutter)
            item {
                Surface(
                    color = CardBg,
                    shape = RoundedCornerShape(16.dp),
                    border = BorderStroke(1.dp, Hairline),
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Column(
                        modifier = Modifier.padding(18.dp),
                        horizontalAlignment = Alignment.CenterHorizontally
                    ) {
                        Box(
                            modifier = Modifier
                                .size(56.dp)
                                .clip(CircleShape)
                                .background(statusColor.copy(alpha = 0.12f)),
                            contentAlignment = Alignment.Center
                        ) {
                            Icon(
                                if (isOnline) Icons.Rounded.Wifi else Icons.Rounded.WifiOff,
                                contentDescription = null,
                                tint = statusColor,
                                modifier = Modifier.size(28.dp)
                            )
                        }
                        Spacer(Modifier.height(10.dp))
                        Text(statusLabel, fontSize = 18.sp, fontWeight = FontWeight.SemiBold, color = PrimaryInk)

                        val displayUrl = diagnostics.targetUrl.ifBlank {
                            config?.serverUrl?.let { GatewayUrlResolver.toHttpBase(it) ?: it }.orEmpty()
                        }
                        if (displayUrl.isNotBlank()) {
                            Spacer(Modifier.height(4.dp))
                            Text(
                                displayUrl,
                                fontSize = 11.sp,
                                fontFamily = FontFamily.Monospace,
                                color = SubtleInk,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                        }

                        if (hasDiagError) {
                            Spacer(Modifier.height(8.dp))
                            Surface(
                                color = Color(0xFFFEF2F2),
                                shape = RoundedCornerShape(10.dp),
                                border = BorderStroke(1.dp, Color(0xFFFECACA)),
                                modifier = Modifier.fillMaxWidth()
                            ) {
                                Column(modifier = Modifier.padding(10.dp)) {
                                    Text(
                                        diagnostics.lastError.orEmpty(),
                                        fontSize = 12.sp,
                                        color = Rose,
                                        fontWeight = FontWeight.Medium
                                    )
                                    if (!diagnostics.tokenConfigured && isAuthError) {
                                        Spacer(Modifier.height(4.dp))
                                        Text(
                                            "Device Token is empty — open Setup and paste your server DEVICE_TOKEN.",
                                            fontSize = 11.sp,
                                            color = Color(0xFF991B1B)
                                        )
                                    }
                                    Spacer(Modifier.height(8.dp))
                                    Row(
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        modifier = Modifier.fillMaxWidth()
                                    ) {
                                        OutlinedButton(
                                            onClick = { BackgroundUssdService.retryNow(context) },
                                            shape = RoundedCornerShape(8.dp),
                                            border = BorderStroke(1.dp, Color(0xFFFCA5A5)),
                                            contentPadding = PaddingValues(horizontal = 10.dp, vertical = 0.dp),
                                            modifier = Modifier.weight(1f).height(38.dp)
                                        ) {
                                            Icon(Icons.Rounded.Refresh, null, tint = Rose, modifier = Modifier.size(14.dp))
                                            Spacer(Modifier.width(4.dp))
                                            Text("Retry", fontSize = 12.sp, color = Rose)
                                        }
                                        OutlinedButton(
                                            onClick = onOpenLogs,
                                            shape = RoundedCornerShape(8.dp),
                                            border = BorderStroke(1.dp, Color(0xFFFCA5A5)),
                                            contentPadding = PaddingValues(horizontal = 10.dp, vertical = 0.dp),
                                            modifier = Modifier.weight(1f).height(38.dp)
                                        ) {
                                            Icon(Icons.Rounded.BugReport, null, tint = Rose, modifier = Modifier.size(14.dp))
                                            Spacer(Modifier.width(4.dp))
                                            Text("Logs", fontSize = 12.sp, color = Rose)
                                        }
                                    }
                                }
                            }
                        }

                        if (config?.serverUrl.isNullOrBlank()) {
                            Spacer(Modifier.height(12.dp))
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
                                Button(
                                    onClick = {
                                        val clip = clipboard.getText()?.text.orEmpty()
                                        val parsed = DeviceTelemetry.parseSetupCode(clip)
                                        if (parsed != null) {
                                            scope.launch {
                                                settingsManager.saveQuickSetup(
                                                    parsed.serverUrl,
                                                    parsed.deviceId,
                                                    parsed.deviceToken
                                                )
                                                feedback = "Setup applied"
                                            }
                                        } else {
                                            onOpenSettings()
                                        }
                                    },
                                    colors = ButtonDefaults.buttonColors(containerColor = PrimaryInk),
                                    shape = RoundedCornerShape(12.dp),
                                    modifier = Modifier.weight(1f).height(46.dp)
                                ) {
                                    Icon(Icons.Rounded.ContentPaste, null, modifier = Modifier.size(18.dp))
                                    Spacer(Modifier.width(6.dp))
                                    Text("Quick Pair")
                                }
                            }
                        } else {
                            Spacer(Modifier.height(14.dp))
                            Button(
                                onClick = {
                                    if (isRunning) {
                                        BackgroundUssdService.stop(context)
                                    } else {
                                        BackgroundUssdService.start(context)
                                    }
                                },
                                colors = ButtonDefaults.buttonColors(
                                    containerColor = if (isRunning) Rose else PrimaryInk
                                ),
                                shape = RoundedCornerShape(12.dp),
                                modifier = Modifier.fillMaxWidth().height(48.dp)
                            ) {
                                Icon(
                                    if (isRunning) Icons.Rounded.Stop else Icons.Rounded.PlayArrow,
                                    contentDescription = null,
                                    modifier = Modifier.size(20.dp)
                                )
                                Spacer(Modifier.width(8.dp))
                                Text(
                                    if (isRunning) "Stop" else "Start",
                                    fontSize = 15.sp,
                                    fontWeight = FontWeight.SemiBold
                                )
                            }
                        }
                        feedback?.let { msg ->
                            Spacer(Modifier.height(8.dp))
                            Text(msg, fontSize = 12.sp, color = Emerald)
                        }
                    }
                }
            }

            // 4 Crisp Icon Telemetry Tiles
            item {
                val batText = battery.level?.let { "$it%" } ?: "—"
                val tempText = battery.tempC?.let { "${it}°" } ?: ""
                val batVal = if (tempText.isNotEmpty()) "$batText $tempText" else batText
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    MetricChip(
                        icon = if (battery.isCharging == true) Icons.Rounded.BatteryChargingFull else Icons.Rounded.BatteryStd,
                        value = batVal,
                        tint = if ((battery.tempC ?: 0.0) >= 45.0) Rose else if (battery.isCharging == true) Emerald else PrimaryInk,
                        modifier = Modifier.weight(1f)
                    )
                    MetricChip(
                        icon = Icons.Rounded.SimCard,
                        value = "${sims.size} SIM",
                        tint = if (sims.isNotEmpty()) PrimaryInk else SubtleInk,
                        modifier = Modifier.weight(1f)
                    )
                    MetricChip(
                        icon = if (perms.lockScreenOpen) Icons.Rounded.LockOpen else Icons.Rounded.Lock,
                        value = if (perms.lockScreenOpen) "Open" else "PIN!",
                        tint = if (perms.lockScreenOpen) Emerald else Amber,
                        modifier = Modifier.weight(1f),
                        onClick = { if (!perms.lockScreenOpen) PermissionsHelper.openSecuritySettings(context) }
                    )
                    MetricChip(
                        icon = Icons.Rounded.Home,
                        value = "Home",
                        tint = PrimaryInk,
                        modifier = Modifier.weight(1f),
                        onClick = { BackgroundUssdService.triggerWakeHome(context) }
                    )
                }
            }

            // Compact Permissions Bar (expands gently on tap)
            if (!perms.allReady || showChecklist) {
                item {
                    Surface(
                        color = CardBg,
                        shape = RoundedCornerShape(14.dp),
                        border = BorderStroke(1.dp, if (perms.allReady) Hairline else Amber.copy(alpha = 0.45f)),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Column(modifier = Modifier.padding(14.dp)) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clickable { showChecklist = !showChecklist },
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Icon(
                                    Icons.Rounded.CheckCircle,
                                    null,
                                    tint = if (perms.allReady) Emerald else Amber,
                                    modifier = Modifier.size(18.dp)
                                )
                                Spacer(Modifier.width(8.dp))
                                Text(
                                    "Checklist ${perms.grantedCount}/${perms.totalCount}",
                                    fontSize = 14.sp,
                                    fontWeight = FontWeight.Medium,
                                    color = PrimaryInk,
                                    modifier = Modifier.weight(1f)
                                )
                                Text(
                                    if (showChecklist) "Hide" else "Fix",
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    color = if (perms.allReady) SubtleInk else Amber
                                )
                            }

                            if (showChecklist || !perms.coreReady) {
                                Spacer(Modifier.height(10.dp))
                                CheckRow(Icons.Rounded.Phone, "Phone & SIM", perms.phoneAndSim) {
                                    permLauncher.launch(
                                        arrayOf(
                                            Manifest.permission.CALL_PHONE,
                                            Manifest.permission.READ_PHONE_STATE,
                                            Manifest.permission.READ_PHONE_NUMBERS
                                        )
                                    )
                                }
                                CheckRow(Icons.Rounded.Sms, "SMS", perms.sms) {
                                    permLauncher.launch(
                                        arrayOf(Manifest.permission.RECEIVE_SMS, Manifest.permission.READ_SMS)
                                    )
                                }
                                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                                    CheckRow(Icons.Rounded.Notifications, "Status", perms.notifications) {
                                        permLauncher.launch(arrayOf(Manifest.permission.POST_NOTIFICATIONS))
                                    }
                                }
                                CheckRow(Icons.Rounded.AccessibilityNew, "Multi-step USSD", perms.accessibility) {
                                    PermissionsHelper.openAccessibilitySettings(context)
                                }
                                CheckRow(Icons.Rounded.Layers, "Overlay (background USSD)", perms.overlay) {
                                    PermissionsHelper.openOverlaySettings(context)
                                }
                                CheckRow(Icons.Rounded.PowerSettingsNew, "Unrestricted battery", perms.batteryUnrestricted) {
                                    PermissionsHelper.openBatteryOptimizationSettings(context)
                                }
                                CheckRow(Icons.Rounded.LockOpen, "No lock PIN", perms.lockScreenOpen) {
                                    PermissionsHelper.openSecuritySettings(context)
                                }
                            }
                        }
                    }
                }
            }

            // Clean SMS Box preview card (raw Connection Logs moved inside Setup → Connection Logs)
            item {
                val smsTimeFmt = remember { SimpleDateFormat("HH:mm", Locale.getDefault()) }
                Surface(
                    color = CardBg,
                    shape = RoundedCornerShape(16.dp),
                    border = BorderStroke(1.dp, Hairline),
                    modifier = Modifier
                        .fillMaxWidth()
                        .clickable { onOpenSms() }
                ) {
                    Column(modifier = Modifier.padding(14.dp)) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            Icon(
                                Icons.Rounded.Sms,
                                contentDescription = null,
                                tint = PrimaryInk,
                                modifier = Modifier.size(18.dp)
                            )
                            Spacer(Modifier.width(8.dp))
                            Text(
                                if (smsTotalCount > 0) "SMS Box ($smsTotalCount)" else "SMS Box",
                                fontSize = 14.sp,
                                fontWeight = FontWeight.SemiBold,
                                color = PrimaryInk,
                                modifier = Modifier.weight(1f)
                            )
                            if (perms.sms) {
                                Surface(
                                    color = PageBg,
                                    shape = RoundedCornerShape(8.dp),
                                    modifier = Modifier.clickable(enabled = !smsSyncState.syncing) {
                                        BackgroundUssdService.syncAllSms(context)
                                        feedback = "Syncing all SMS to server…"
                                    }
                                ) {
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp)
                                    ) {
                                        Icon(
                                            Icons.Rounded.Sync,
                                            contentDescription = "Sync all SMS",
                                            tint = PrimaryInk,
                                            modifier = Modifier.size(13.dp)
                                        )
                                        Spacer(Modifier.width(4.dp))
                                        Text(
                                            if (smsSyncState.syncing && smsSyncState.totalCount > 0) {
                                                "${smsSyncState.syncedCount}/${smsSyncState.totalCount}"
                                            } else if (smsSyncState.syncing) {
                                                "Syncing…"
                                            } else {
                                                "Sync All"
                                            },
                                            fontSize = 11.sp,
                                            fontWeight = FontWeight.Medium,
                                            color = PrimaryInk
                                        )
                                    }
                                }
                                Spacer(Modifier.width(4.dp))
                            }
                            Icon(
                                Icons.Rounded.ChevronRight,
                                contentDescription = "Open SMS Box",
                                tint = SubtleInk,
                                modifier = Modifier.size(20.dp)
                            )
                        }

                        if (!perms.sms) {
                            Spacer(Modifier.height(6.dp))
                            Text(
                                "Allow SMS permission to view & sync phone messages.",
                                fontSize = 12.sp,
                                color = SubtleInk
                            )
                        } else if (smsPreview.isEmpty()) {
                            Spacer(Modifier.height(6.dp))
                            Text(
                                "Tap to view messages and sync your inbox to the dashboard.",
                                fontSize = 12.sp,
                                color = SubtleInk
                            )
                        } else {
                            Spacer(Modifier.height(8.dp))
                            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                smsPreview.take(2).forEach { sms ->
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .clip(RoundedCornerShape(8.dp))
                                            .background(PageBg)
                                            .padding(horizontal = 10.dp, vertical = 7.dp),
                                        verticalAlignment = Alignment.Top
                                    ) {
                                        Column(modifier = Modifier.weight(1f)) {
                                            Text(
                                                sms.sender,
                                                fontSize = 12.sp,
                                                fontWeight = FontWeight.SemiBold,
                                                color = PrimaryInk,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis
                                            )
                                            Text(
                                                sms.body,
                                                fontSize = 11.sp,
                                                color = SubtleInk,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis
                                            )
                                        }
                                        Spacer(Modifier.width(8.dp))
                                        Text(
                                            if (sms.timestamp > 0L) smsTimeFmt.format(Date(sms.timestamp)) else "",
                                            fontSize = 10.sp,
                                            color = SubtleInk
                                        )
                                    }
                                }
                            }
                        }
                        if (!smsSyncState.syncing && !smsSyncState.lastMessage.isNullOrBlank()) {
                            Spacer(Modifier.height(6.dp))
                            Text(
                                smsSyncState.lastMessage.orEmpty(),
                                fontSize = 11.sp,
                                color = Emerald
                            )
                        }
                    }
                }
            }

            // Live Active USSD & Queue card (with Force Close / Clear Queue)
            activeUssd?.let { live ->
                item(key = "active_ussd_card") {
                    Surface(
                        color = Color(0xFFFFFBEB),
                        shape = RoundedCornerShape(14.dp),
                        border = BorderStroke(1.dp, Color(0xFFFDE68A)),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Column(modifier = Modifier.padding(14.dp)) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Box(
                                    modifier = Modifier
                                        .size(9.dp)
                                        .clip(CircleShape)
                                        .background(Amber)
                                )
                                Spacer(Modifier.width(8.dp))
                                Text(
                                    if (live.isRunning) "USSD Running · ${live.ussdCode}" else "Queued · ${live.ussdCode}",
                                    fontSize = 13.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    fontFamily = FontFamily.Monospace,
                                    color = PrimaryInk,
                                    modifier = Modifier.weight(1f),
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                                if (live.queuedCount > 0) {
                                    Text(
                                        "+${live.queuedCount} queued",
                                        fontSize = 11.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        color = Amber
                                    )
                                }
                            }
                            if (live.phase.isNotBlank()) {
                                Spacer(Modifier.height(4.dp))
                                Text(
                                    live.phase,
                                    fontSize = 12.sp,
                                    color = SubtleInk,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                            if (live.queuedCodes.isNotEmpty()) {
                                Spacer(Modifier.height(4.dp))
                                Text(
                                    "Next: ${live.queuedCodes.joinToString(", ")}",
                                    fontSize = 11.sp,
                                    fontFamily = FontFamily.Monospace,
                                    color = SubtleInk,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                            Spacer(Modifier.height(10.dp))
                            Row(
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                modifier = Modifier.fillMaxWidth()
                            ) {
                                Button(
                                    onClick = {
                                        BackgroundUssdService.cancelActiveUssd(context)
                                        feedback = "Force-closing active USSD…"
                                    },
                                    colors = ButtonDefaults.buttonColors(
                                        containerColor = Rose,
                                        contentColor = Color.White
                                    ),
                                    shape = RoundedCornerShape(10.dp),
                                    modifier = Modifier.weight(1f)
                                ) {
                                    Icon(Icons.Rounded.Stop, null, modifier = Modifier.size(16.dp))
                                    Spacer(Modifier.width(4.dp))
                                    Text("Force Close", fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                                }
                                if (live.queuedCount > 0) {
                                    OutlinedButton(
                                        onClick = {
                                            BackgroundUssdService.clearQueue(context)
                                            feedback = "Clearing USSD queue…"
                                        },
                                        border = BorderStroke(1.dp, Rose),
                                        colors = ButtonDefaults.outlinedButtonColors(contentColor = Rose),
                                        shape = RoundedCornerShape(10.dp),
                                        modifier = Modifier.weight(1f)
                                    ) {
                                        Icon(Icons.Rounded.DeleteOutline, null, modifier = Modifier.size(16.dp))
                                        Spacer(Modifier.width(4.dp))
                                        Text("Clear All", fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                                    }
                                }
                            }
                        }
                    }
                }
            }

            // Recent runs (deduplicated per execution_id, with Force Close / Delete)
            if (recentResults.isNotEmpty()) {
                item {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(start = 4.dp, top = 4.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Text(
                            "Recent (${recentResults.size})",
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = SubtleInk,
                            modifier = Modifier.weight(1f)
                        )
                        TextButton(
                            onClick = {
                                scope.launch(Dispatchers.IO) {
                                    ussdResultDao.clearAll()
                                }
                                feedback = "Cleared recent USSD history"
                            }
                        ) {
                            Text("Clear", fontSize = 12.sp, color = SubtleInk)
                        }
                    }
                }
                items(recentResults.take(20), key = { it.executionId.ifBlank { it.id.toString() } }) { row ->
                    val isRowActive = row.status.lowercase() in setOf("running", "queued", "dispatched")
                    RecentRow(
                        item = row,
                        onForceClose = if (isRowActive) {
                            {
                                BackgroundUssdService.cancelActiveUssd(context)
                                scope.launch(Dispatchers.IO) {
                                    if (row.executionId.isNotBlank() && activeUssd?.executionId != row.executionId) {
                                        ussdResultDao.insert(
                                            UssdResultEntity(
                                                executionId = row.executionId,
                                                ussdCode = row.ussdCode,
                                                status = "cancelled",
                                                response = "Force-closed manually on phone."
                                            )
                                        )
                                    }
                                }
                                feedback = "Force-closed ${row.ussdCode}"
                            }
                        } else null,
                        onDelete = {
                            scope.launch(Dispatchers.IO) {
                                if (row.executionId.isNotBlank()) {
                                    ussdResultDao.deleteByExecutionId(row.executionId)
                                }
                            }
                        }
                    )
                }
            }

            item { Spacer(Modifier.height(16.dp)) }
        }
    }
}

@Composable
private fun MetricChip(
    icon: ImageVector,
    value: String,
    tint: Color,
    modifier: Modifier = Modifier,
    onClick: (() -> Unit)? = null
) {
    Surface(
        color = CardBg,
        shape = RoundedCornerShape(12.dp),
        border = BorderStroke(1.dp, Hairline),
        modifier = modifier
            .height(62.dp)
            .let { if (onClick != null) it.clickable { onClick() } else it }
    ) {
        Column(
            modifier = Modifier.fillMaxSize().padding(6.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center
        ) {
            Icon(icon, contentDescription = null, tint = tint, modifier = Modifier.size(18.dp))
            Spacer(Modifier.height(4.dp))
            Text(value, fontSize = 11.sp, fontWeight = FontWeight.SemiBold, color = PrimaryInk, maxLines = 1)
        }
    }
}

@Composable
private fun CheckRow(icon: ImageVector, label: String, done: Boolean, onClick: () -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .clickable(enabled = !done, onClick = onClick)
            .padding(vertical = 8.dp, horizontal = 4.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Icon(icon, null, tint = if (done) Emerald else SubtleInk, modifier = Modifier.size(18.dp))
        Spacer(Modifier.width(10.dp))
        Text(label, fontSize = 13.sp, color = PrimaryInk, modifier = Modifier.weight(1f))
        Text(
            if (done) "OK" else "Allow",
            fontSize = 12.sp,
            fontWeight = FontWeight.SemiBold,
            color = if (done) Emerald else PrimaryInk
        )
    }
}

@Composable
private fun RecentRow(
    item: UssdResultEntity,
    onForceClose: (() -> Unit)? = null,
    onDelete: (() -> Unit)? = null
) {
    val statusLower = item.status.lowercase()
    val dot = when (statusLower) {
        "success", "success_forced" -> Emerald
        "running", "queued", "dispatched" -> Amber
        else -> Rose
    }
    val timeStr = remember(item.timestamp) {
        SimpleDateFormat("HH:mm:ss", Locale.getDefault()).format(Date(item.timestamp))
    }
    Surface(
        color = CardBg,
        shape = RoundedCornerShape(12.dp),
        border = BorderStroke(1.dp, Hairline),
        modifier = Modifier.fillMaxWidth()
    ) {
        Row(
            modifier = Modifier.padding(start = 12.dp, top = 10.dp, bottom = 10.dp, end = 6.dp),
            verticalAlignment = Alignment.Top
        ) {
            Box(
                modifier = Modifier
                    .padding(top = 5.dp)
                    .size(8.dp)
                    .clip(CircleShape)
                    .background(dot)
            )
            Spacer(Modifier.width(10.dp))
            Column(modifier = Modifier.weight(1f)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        item.ussdCode,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.SemiBold,
                        fontFamily = FontFamily.Monospace,
                        color = PrimaryInk
                    )
                    Spacer(Modifier.width(6.dp))
                    Text(
                        statusLower.replace('_', ' '),
                        fontSize = 10.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = dot
                    )
                    Spacer(Modifier.weight(1f))
                    Text(timeStr, fontSize = 11.sp, color = SubtleInk)
                }
                if (item.response.isNotBlank()) {
                    Spacer(Modifier.height(2.dp))
                    Text(
                        item.response,
                        fontSize = 12.sp,
                        color = SubtleInk,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis
                    )
                }
            }
            if (onForceClose != null) {
                IconButton(
                    onClick = onForceClose,
                    modifier = Modifier.size(28.dp)
                ) {
                    Icon(
                        Icons.Rounded.Stop,
                        contentDescription = "Force close",
                        tint = Rose,
                        modifier = Modifier.size(16.dp)
                    )
                }
            }
            if (onDelete != null) {
                IconButton(
                    onClick = onDelete,
                    modifier = Modifier.size(28.dp)
                ) {
                    Icon(
                        Icons.Rounded.Close,
                        contentDescription = "Delete",
                        tint = SubtleInk,
                        modifier = Modifier.size(15.dp)
                    )
                }
            }
        }
    }
}
