package com.iot.simmanager.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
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
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.ArrowBack
import androidx.compose.material.icons.rounded.Bolt
import androidx.compose.material.icons.rounded.BugReport
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.ChevronRight
import androidx.compose.material.icons.rounded.ContentPaste
import androidx.compose.material.icons.rounded.ExpandLess
import androidx.compose.material.icons.rounded.ExpandMore
import androidx.compose.material.icons.rounded.Home
import androidx.compose.material.icons.rounded.Link
import androidx.compose.material.icons.rounded.Save
import androidx.compose.material.icons.rounded.Sms
import androidx.compose.material.icons.rounded.Tune
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.iot.simmanager.data.local.SettingsManager
import com.iot.simmanager.data.remote.GatewayUrlResolver
import com.iot.simmanager.data.remote.HttpGatewayClient
import com.iot.simmanager.service.BackgroundUssdService
import com.iot.simmanager.utils.AppLogger
import com.iot.simmanager.utils.DeviceTelemetry
import kotlinx.coroutines.launch

private val BgPage = Color(0xFFF4F6F8)
private val BgCard = Color(0xFFFFFFFF)
private val BorderSoft = Color(0xFFE2E8F0)
private val Ink = Color(0xFF0F172A)
private val Muted = Color(0xFF64748B)
private val GreenOk = Color(0xFF059669)
private val RedErr = Color(0xFFDC2626)

@Composable
fun SettingsScreen(
    settingsManager: SettingsManager,
    httpClient: HttpGatewayClient,
    repository: com.iot.simmanager.domain.repository.UssdRepository,
    onBack: () -> Unit,
    onOpenLogs: (() -> Unit)? = null
) {
    val context = LocalContext.current
    val clipboard = LocalClipboardManager.current
    val scope = rememberCoroutineScope()

    var statusNote by remember { mutableStateOf("") }
    var serverUrl by remember { mutableStateOf("") }
    var deviceId by remember { mutableStateOf("") }
    var deviceToken by remember { mutableStateOf("") }
    var showToken by remember { mutableStateOf(false) }
    var transportMode by remember { mutableStateOf("AUTO") }
    var executionMethod by remember { mutableStateOf("AUTO") }
    var defaultSimSlot by remember { mutableStateOf(-1) }
    var smsForward by remember { mutableStateOf(true) }
    var remoteLogs by remember { mutableStateOf(false) }
    var autoWakeAndHome by remember { mutableStateOf(true) }
    var dismissAfterUssd by remember { mutableStateOf(true) }
    var keepAwakeOnCharge by remember { mutableStateOf(false) }
    var configVersion by remember { mutableStateOf(0) }

    var showTimings by remember { mutableStateOf(false) }
    var graceMs by remember { mutableStateOf("2000") }
    var cooldownMs by remember { mutableStateOf("2000") }
    var inputDelayMs by remember { mutableStateOf("350") }
    var timeoutMs by remember { mutableStateOf("35000") }
    var settleMs by remember { mutableStateOf("600") }
    var interDelayMs by remember { mutableStateOf("1500") }

    var testing by remember { mutableStateOf(false) }
    var bannerMsg by remember { mutableStateOf<Pair<Boolean, String>?>(null) }

    LaunchedEffect(Unit) {
        val cfg = settingsManager.getConfig()
        serverUrl = cfg.serverUrl
        deviceId = cfg.deviceId
        deviceToken = cfg.deviceToken
        transportMode = cfg.transportMode
        executionMethod = cfg.executionMethod
        defaultSimSlot = cfg.defaultSimSlot
        smsForward = cfg.smsForwardEnabled
        remoteLogs = cfg.remoteDebugLogs
        autoWakeAndHome = cfg.autoWakeAndHome
        dismissAfterUssd = cfg.dismissAfterUssd
        keepAwakeOnCharge = cfg.keepAwakeOnCharge
        configVersion = cfg.configVersion
        graceMs = cfg.gracePeriodMs.toString()
        cooldownMs = cfg.stepCooldownMs.toString()
        inputDelayMs = cfg.stepInputDelayMs.toString()
        timeoutMs = cfg.tier2TimeoutMs.toString()
        settleMs = cfg.settlingDelayMs.toString()
        interDelayMs = cfg.interCommandDelayMs.toString()
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(BgPage)
            .statusBarsPadding()
            .navigationBarsPadding()
    ) {
        // Minimal top bar
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(BgCard)
                .padding(horizontal = 8.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            IconButton(onClick = onBack) {
                Icon(Icons.Rounded.ArrowBack, contentDescription = "Back", tint = Ink)
            }
            Text("Setup", fontSize = 18.sp, fontWeight = FontWeight.SemiBold, color = Ink)
            Spacer(Modifier.weight(1f))
            if (configVersion > 0) {
                Surface(
                    shape = RoundedCornerShape(8.dp),
                    color = Color(0xFFF1F5F9),
                    modifier = Modifier.padding(end = 12.dp)
                ) {
                    Text(
                        "v$configVersion",
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Medium,
                        color = Muted,
                        modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp)
                    )
                }
            }
        }

        Column(
            modifier = Modifier
                .weight(1f)
                .verticalScroll(rememberScrollState())
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            SmsStatusCard(repository = repository, busy = { msg -> statusNote = msg })
            if (statusNote.isNotEmpty()) Text(statusNote, color = Muted)

            // 1-Tap Paste Setup Code
            OutlinedButton(
                onClick = {
                    val clip = clipboard.getText()?.text.orEmpty()
                    val parsed = DeviceTelemetry.parseSetupCode(clip)
                    if (parsed != null) {
                        serverUrl = parsed.serverUrl
                        parsed.deviceId?.let { deviceId = it }
                        parsed.deviceToken?.let { deviceToken = it }
                        bannerMsg = true to "Code applied"
                    } else {
                        bannerMsg = false to "Copy epa://setup code first"
                    }
                },
                modifier = Modifier.fillMaxWidth().height(46.dp),
                shape = RoundedCornerShape(12.dp),
                border = BorderStroke(1.dp, BorderSoft)
            ) {
                Icon(Icons.Rounded.ContentPaste, null, modifier = Modifier.size(18.dp), tint = Ink)
                Spacer(Modifier.width(8.dp))
                Text("Paste Setup Code", color = Ink, fontWeight = FontWeight.Medium)
            }

            // Connection card
            CardBox {
                val urlWarning = when {
                    serverUrl.isBlank() -> null
                    GatewayUrlResolver.isVercelConsoleUrl(serverUrl) ->
                        "Use your live https://<app>.vercel.app URL, not vercel.com console"
                    GatewayUrlResolver.isCleartextNonLocal(serverUrl) ->
                        "Android blocks plain http:// — use https://"
                    else -> null
                }
                OutlinedTextField(
                    value = serverUrl,
                    onValueChange = { serverUrl = it },
                    label = { Text("Server URL") },
                    placeholder = { Text("https://your-app.vercel.app") },
                    supportingText = {
                        Text(
                            urlWarning ?: "Same URL for Dashboard & API (single Vercel app)",
                            fontSize = 11.sp,
                            color = if (urlWarning != null) RedErr else Muted
                        )
                    },
                    isError = urlWarning != null,
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(10.dp)
                )
                Spacer(Modifier.height(10.dp))
                OutlinedTextField(
                    value = deviceId,
                    onValueChange = { deviceId = it },
                    label = { Text("Phone ID") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(10.dp)
                )
                Spacer(Modifier.height(10.dp))
                OutlinedTextField(
                    value = deviceToken,
                    onValueChange = { deviceToken = it },
                    label = { Text("Device Token") },
                    supportingText = {
                        Text(
                            "Required on Vercel / production (matches DEVICE_TOKEN)",
                            fontSize = 11.sp,
                            color = Muted
                        )
                    },
                    singleLine = true,
                    visualTransformation = if (showToken) VisualTransformation.None else PasswordVisualTransformation(),
                    trailingIcon = {
                        Text(
                            if (showToken) "Hide" else "Show",
                            fontSize = 12.sp,
                            color = Muted,
                            modifier = Modifier
                                .clickable { showToken = !showToken }
                                .padding(horizontal = 10.dp)
                        )
                    },
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(10.dp)
                )
                Spacer(Modifier.height(10.dp))
                OutlinedButton(
                    onClick = {
                        if (testing) return@OutlinedButton
                        testing = true
                        bannerMsg = null
                        scope.launch {
                            val trimmedUrl = serverUrl.trim()
                            val trimmedId = deviceId.trim().ifBlank { "phone-1" }
                            val trimmedTok = deviceToken.trim()
                            val t0 = System.currentTimeMillis()
                            val healthRes = httpClient.fetchHealth(trimmedUrl)
                            val healthMs = (System.currentTimeMillis() - t0).coerceAtLeast(0L)
                            if (healthRes.isFailure) {
                                val err = healthRes.exceptionOrNull()?.message ?: "Unreachable"
                                AppLogger.e("SetupTest", "Health failed (${healthMs}ms): $err", localOnly = true)
                                testing = false
                                bannerMsg = false to "Server unreachable: $err"
                                return@launch
                            }
                            val h = healthRes.getOrThrow()
                            val mode = if (h.realtime == "polling") "Poll" else "WS"
                            val healthLine = "Server OK (${healthMs}ms): ${h.engine ?: "epa"} · $mode · ${h.storage ?: "db"}"

                            val t1 = System.currentTimeMillis()
                            val authRes = httpClient.testDeviceAuth(trimmedUrl, trimmedId, trimmedTok)
                            val authMs = (System.currentTimeMillis() - t1).coerceAtLeast(0L)
                            testing = false
                            bannerMsg = authRes.fold(
                                onSuccess = {
                                    AppLogger.i("SetupTest", "$healthLine | Auth OK (${authMs}ms) id=$trimmedId", localOnly = true)
                                    true to "$healthLine\nAuth OK (${authMs}ms) · id=$trimmedId"
                                },
                                onFailure = { e ->
                                    val err = e.message ?: "Auth rejected"
                                    val tokNote = if (h.deviceAuthConfigured == true && trimmedTok.isEmpty()) {
                                        "\nServer requires DEVICE_TOKEN — paste it above."
                                    } else ""
                                    AppLogger.w("SetupTest", "$healthLine | Auth failed (${authMs}ms): $err", localOnly = true)
                                    false to "$healthLine\nAuth failed: $err$tokNote"
                                }
                            )
                        }
                    },
                    modifier = Modifier.fillMaxWidth().height(42.dp),
                    shape = RoundedCornerShape(10.dp),
                    border = BorderStroke(1.dp, BorderSoft)
                ) {
                    if (testing) {
                        CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                    } else {
                        Icon(Icons.Rounded.Link, null, modifier = Modifier.size(16.dp), tint = Ink)
                    }
                    Spacer(Modifier.width(6.dp))
                    Text("Test Connection & Token", color = Ink)
                }
                bannerMsg?.let { (ok, msg) ->
                    Spacer(Modifier.height(8.dp))
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = if (ok) Color(0xFFECFDF5) else Color(0xFFFEF2F2),
                        border = BorderStroke(1.dp, if (ok) Color(0xFFA7F3D0) else Color(0xFFFECACA)),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Text(
                            msg,
                            fontSize = 12.sp,
                            lineHeight = 16.sp,
                            color = if (ok) GreenOk else RedErr,
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 9.dp)
                        )
                    }
                }
            }

            // Modes (classic icon pills)
            CardBox {
                PillSelector(
                    label = "Link",
                    options = listOf("AUTO" to "Auto", "WEBSOCKET" to "WS", "HTTP_POLL" to "Poll"),
                    selected = transportMode,
                    onSelect = { transportMode = it }
                )
                Spacer(Modifier.height(10.dp))
                PillSelector(
                    label = "USSD",
                    options = listOf("AUTO" to "Auto", "ACCESSIBILITY" to "Menu", "TELEPHONY" to "Fast"),
                    selected = executionMethod,
                    onSelect = { executionMethod = it }
                )
                Spacer(Modifier.height(10.dp))
                PillSelector(
                    label = "SIM",
                    options = listOf("-1" to "Auto", "0" to "SIM 1", "1" to "SIM 2"),
                    selected = defaultSimSlot.toString(),
                    onSelect = { defaultSimSlot = it.toIntOrNull() ?: -1 }
                )
            }

            // 24/7 Server Phone Switches (minimal text, clear icons)
            CardBox {
                ToggleRow(Icons.Rounded.Home, "Wake & Home", autoWakeAndHome) { autoWakeAndHome = it }
                ToggleRow(Icons.Rounded.Check, "Auto-dismiss dialog", dismissAfterUssd) { dismissAfterUssd = it }
                ToggleRow(Icons.Rounded.Bolt, "Stay awake on charge", keepAwakeOnCharge) { keepAwakeOnCharge = it }
                ToggleRow(Icons.Rounded.Sms, "SMS forwarding", smsForward) { smsForward = it }
                ToggleRow(Icons.Rounded.BugReport, "Remote logs", remoteLogs) { remoteLogs = it }
            }

            // Collapsible Timings (for power users only)
            CardBox {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clickable { showTimings = !showTimings }
                        .padding(vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Icon(Icons.Rounded.Tune, null, tint = Muted, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(8.dp))
                    Text("Timings (ms)", fontSize = 14.sp, fontWeight = FontWeight.Medium, color = Ink)
                    Spacer(Modifier.weight(1f))
                    Icon(
                        if (showTimings) Icons.Rounded.ExpandLess else Icons.Rounded.ExpandMore,
                        null,
                        tint = Muted
                    )
                }
                if (showTimings) {
                    Spacer(Modifier.height(10.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        NumField("Cooldown", cooldownMs, { cooldownMs = it }, Modifier.weight(1f))
                        NumField("Gap", interDelayMs, { interDelayMs = it }, Modifier.weight(1f))
                    }
                    Spacer(Modifier.height(8.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        NumField("Input", inputDelayMs, { inputDelayMs = it }, Modifier.weight(1f))
                        NumField("Settle", settleMs, { settleMs = it }, Modifier.weight(1f))
                    }
                    Spacer(Modifier.height(8.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        NumField("Grace", graceMs, { graceMs = it }, Modifier.weight(1f))
                        NumField("Timeout", timeoutMs, { timeoutMs = it }, Modifier.weight(1f))
                    }
                }
            }

            if (onOpenLogs != null) {
                CardBox {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable { onOpenLogs() },
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Icon(Icons.Rounded.BugReport, null, tint = Muted, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(10.dp))
                        Column(modifier = Modifier.weight(1f)) {
                            Text("Connection Logs", fontSize = 14.sp, fontWeight = FontWeight.Medium, color = Ink)
                            Text("HTTP diagnostics & live debug console", fontSize = 11.sp, color = Muted)
                        }
                        Icon(Icons.Rounded.ChevronRight, null, tint = Muted, modifier = Modifier.size(20.dp))
                    }
                }
            }
        }

        // Sticky Save button
        Surface(
            color = BgCard,
            shadowElevation = 2.dp,
            modifier = Modifier.fillMaxWidth()
        ) {
            Button(
                onClick = {
                    scope.launch {
                        settingsManager.saveConnectionSettings(
                            serverUrl = serverUrl,
                            deviceId = deviceId,
                            deviceToken = deviceToken,
                            transportMode = transportMode,
                            executionMethod = executionMethod,
                            defaultSimSlot = defaultSimSlot,
                            smsForwardEnabled = smsForward,
                            remoteDebugLogs = remoteLogs,
                            autoWakeAndHome = autoWakeAndHome,
                            dismissAfterUssd = dismissAfterUssd,
                            keepAwakeOnCharge = keepAwakeOnCharge
                        )
                        settingsManager.saveTimingSettings(
                            gracePeriodMs = graceMs.toLongOrNull() ?: 2000L,
                            stepCooldownMs = cooldownMs.toLongOrNull() ?: 2000L,
                            stepInputDelayMs = inputDelayMs.toLongOrNull() ?: 350L,
                            tier2TimeoutMs = timeoutMs.toLongOrNull() ?: 35000L,
                            settlingDelayMs = settleMs.toLongOrNull() ?: 600L,
                            interCommandDelayMs = interDelayMs.toLongOrNull() ?: 1500L
                        )
                        if (BackgroundUssdService.isServiceRunning.value) {
                            BackgroundUssdService.start(context)
                        }
                        onBack()
                    }
                },
                colors = ButtonDefaults.buttonColors(containerColor = Ink),
                shape = RoundedCornerShape(12.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 12.dp)
                    .height(48.dp)
            ) {
                Icon(Icons.Rounded.Save, null, modifier = Modifier.size(18.dp))
                Spacer(Modifier.width(8.dp))
                Text("Save", fontWeight = FontWeight.SemiBold)
            }
        }
    }
}

@Composable
private fun CardBox(content: @Composable () -> Unit) {
    Surface(
        color = BgCard,
        shape = RoundedCornerShape(14.dp),
        border = BorderStroke(1.dp, BorderSoft),
        modifier = Modifier.fillMaxWidth()
    ) {
        Column(modifier = Modifier.padding(14.dp)) { content() }
    }
}

@Composable
private fun PillSelector(
    label: String,
    options: List<Pair<String, String>>,
    selected: String,
    onSelect: (String) -> Unit
) {
    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
        Text(label, fontSize = 13.sp, color = Muted, modifier = Modifier.width(52.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.weight(1f)) {
            options.forEach { (value, title) ->
                val active = value == selected
                Surface(
                    shape = RoundedCornerShape(9.dp),
                    color = if (active) Ink else Color(0xFFF1F5F9),
                    modifier = Modifier
                        .weight(1f)
                        .height(36.dp)
                        .clickable { onSelect(value) }
                ) {
                    Row(
                        horizontalArrangement = Arrangement.Center,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Text(
                            title,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium,
                            color = if (active) Color.White else Ink
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun ToggleRow(icon: ImageVector, label: String, checked: Boolean, onChange: (Boolean) -> Unit) {
    Row(
        modifier = Modifier.fillMaxWidth().padding(vertical = 3.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Icon(icon, null, tint = Muted, modifier = Modifier.size(18.dp))
        Spacer(Modifier.width(10.dp))
        Text(label, fontSize = 14.sp, color = Ink, modifier = Modifier.weight(1f))
        Switch(checked = checked, onCheckedChange = onChange)
    }
}

@Composable
private fun NumField(label: String, value: String, onChange: (String) -> Unit, modifier: Modifier) {
    OutlinedTextField(
        value = value,
        onValueChange = { onChange(it.filter { ch -> ch.isDigit() }) },
        label = { Text(label, fontSize = 11.sp) },
        singleLine = true,
        shape = RoundedCornerShape(9.dp),
        modifier = modifier
    )
}
