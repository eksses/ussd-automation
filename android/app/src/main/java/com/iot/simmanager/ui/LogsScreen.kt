package com.iot.simmanager.ui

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
import androidx.compose.material.icons.rounded.ArrowBack
import androidx.compose.material.icons.rounded.BugReport
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.DeleteOutline
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.iot.simmanager.service.BackgroundUssdService
import com.iot.simmanager.utils.AppLogger
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

private val LogPageBg = Color(0xFFF4F6F8)
private val LogCardBg = Color(0xFFFFFFFF)
private val LogHairline = Color(0xFFE2E8F0)
private val LogInk = Color(0xFF0F172A)
private val LogMuted = Color(0xFF64748B)
private val LogGreen = Color(0xFF059669)
private val LogAmber = Color(0xFFD97706)
private val LogRed = Color(0xFFDC2626)

@Composable
fun LogsScreen(onBack: () -> Unit) {
    val context = LocalContext.current
    val clipboard = LocalClipboardManager.current
    val isRunning by BackgroundUssdService.isServiceRunning.collectAsState()
    val isOnline by BackgroundUssdService.isOnline.collectAsState()
    val transport by BackgroundUssdService.activeTransport.collectAsState()
    val diagnostics by BackgroundUssdService.diagnostics.collectAsState()
    val appLogs by AppLogger.logs.collectAsState()

    var filter by remember { mutableStateOf("ALL") } // ALL | WARN | ERR
    var notice by remember { mutableStateOf<String?>(null) }

    val timeFmt = remember { SimpleDateFormat("HH:mm:ss", Locale.US) }

    val visibleLogs = remember(appLogs, filter) {
        val list = when (filter) {
            "ERR" -> appLogs.filter { it.level == "E" }
            "WARN" -> appLogs.filter { it.level == "E" || it.level == "W" }
            else -> appLogs
        }
        list.asReversed()
    }

    val dotColor = when {
        isOnline -> LogGreen
        isRunning && (diagnostics.state == "error" || diagnostics.state == "auth_error") -> LogRed
        isRunning -> LogAmber
        else -> LogMuted
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(LogPageBg)
            .statusBarsPadding()
            .navigationBarsPadding()
    ) {
        // Top header
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(LogCardBg)
                .padding(horizontal = 8.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            IconButton(onClick = onBack) {
                Icon(Icons.Rounded.ArrowBack, contentDescription = "Back", tint = LogInk)
            }
            Column(modifier = Modifier.weight(1f)) {
                Text("Connection Logs", fontSize = 17.sp, fontWeight = FontWeight.Bold, color = LogInk)
                Text(
                    "${appLogs.size} events · ${if (isOnline) "Online ($transport)" else diagnostics.state}",
                    fontSize = 11.sp,
                    color = LogMuted
                )
            }
            IconButton(
                onClick = {
                    val dump = visibleLogs.take(150).joinToString("\n") { it.formatted() }
                    clipboard.setText(AnnotatedString(dump))
                    notice = "Copied ${visibleLogs.take(150).size} lines"
                },
                enabled = visibleLogs.isNotEmpty()
            ) {
                Icon(Icons.Rounded.ContentCopy, contentDescription = "Copy logs", tint = LogMuted)
            }
            IconButton(
                onClick = {
                    AppLogger.clear()
                    notice = "Logs cleared"
                },
                enabled = appLogs.isNotEmpty()
            ) {
                Icon(Icons.Rounded.DeleteOutline, contentDescription = "Clear logs", tint = LogMuted)
            }
        }

        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(horizontal = 16.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            // Live HTTP / WS diagnostics summary card
            Surface(
                color = LogCardBg,
                shape = RoundedCornerShape(14.dp),
                border = BorderStroke(1.dp, LogHairline),
                modifier = Modifier.fillMaxWidth()
            ) {
                Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Box(
                            modifier = Modifier
                                .size(9.dp)
                                .clip(CircleShape)
                                .background(dotColor)
                        )
                        Spacer(Modifier.width(8.dp))
                        Text(
                            "Diagnostics",
                            fontSize = 13.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = LogInk,
                            modifier = Modifier.weight(1f)
                        )
                        OutlinedButton(
                            onClick = { BackgroundUssdService.retryNow(context) },
                            shape = RoundedCornerShape(8.dp),
                            border = BorderStroke(1.dp, LogHairline),
                            contentPadding = PaddingValues(horizontal = 10.dp, vertical = 0.dp),
                            modifier = Modifier.height(30.dp)
                        ) {
                            Icon(Icons.Rounded.Refresh, null, tint = LogInk, modifier = Modifier.size(13.dp))
                            Spacer(Modifier.width(4.dp))
                            Text("Retry", fontSize = 11.sp, color = LogInk)
                        }
                    }

                    if (diagnostics.targetUrl.isNotBlank()) {
                        DiagLine("Server", diagnostics.targetUrl)
                    }
                    val codePart = diagnostics.lastHttpCode?.let { "HTTP $it" } ?: "—"
                    val latPart = diagnostics.lastLatencyMs?.let { " · ${it}ms" } ?: ""
                    DiagLine("Last call", "${diagnostics.lastEndpoint.ifBlank { "—" }} ($codePart$latPart)")
                    DiagLine(
                        "Attempts",
                        "#${diagnostics.attemptCount} · Errors: ${diagnostics.consecutiveErrors}" +
                            (diagnostics.lastSuccessAtMs?.let { " · OK ${timeFmt.format(Date(it))}" } ?: "")
                    )
                    diagnostics.lastError?.takeIf { it.isNotBlank() }?.let { err ->
                        Surface(
                            color = Color(0xFFFEF2F2),
                            shape = RoundedCornerShape(8.dp),
                            border = BorderStroke(1.dp, Color(0xFFFECACA)),
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Text(
                                err,
                                fontSize = 11.sp,
                                color = LogRed,
                                modifier = Modifier.padding(8.dp)
                            )
                        }
                    }
                }
            }

            // Level filter chips
            Row(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier.fillMaxWidth()
            ) {
                listOf("ALL" to "All", "WARN" to "Warn & Err", "ERR" to "Errors").forEach { (id, label) ->
                    val active = filter == id
                    Surface(
                        color = if (active) LogInk else LogCardBg,
                        shape = RoundedCornerShape(999.dp),
                        border = BorderStroke(1.dp, if (active) LogInk else LogHairline),
                        modifier = Modifier.clickable { filter = id }
                    ) {
                        Text(
                            label,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.Medium,
                            color = if (active) Color.White else LogMuted,
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp)
                        )
                    }
                }
                Spacer(Modifier.weight(1f))
                notice?.let { msg ->
                    Text(msg, fontSize = 11.sp, color = LogGreen)
                }
            }

            // Console list
            Surface(
                color = Color(0xFF0F172A),
                shape = RoundedCornerShape(14.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f)
            ) {
                if (visibleLogs.isEmpty()) {
                    Column(
                        modifier = Modifier.fillMaxSize().padding(24.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.Center
                    ) {
                        Icon(
                            Icons.Rounded.BugReport,
                            contentDescription = null,
                            tint = Color(0xFF475569),
                            modifier = Modifier.size(28.dp)
                        )
                        Spacer(Modifier.height(8.dp))
                        Text(
                            "No log events matching this filter.",
                            fontSize = 12.sp,
                            color = Color(0xFF94A3B8)
                        )
                    }
                } else {
                    LazyColumn(
                        modifier = Modifier.fillMaxSize(),
                        contentPadding = PaddingValues(12.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp)
                    ) {
                        items(visibleLogs.take(250)) { line ->
                            val lineColor = when (line.level) {
                                "E" -> Color(0xFFFCA5A5)
                                "W" -> Color(0xFFFDE68A)
                                else -> Color(0xFFE2E8F0)
                            }
                            Text(
                                line.formatted(),
                                fontSize = 10.sp,
                                lineHeight = 14.sp,
                                fontFamily = FontFamily.Monospace,
                                color = lineColor
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun DiagLine(label: String, value: String) {
    Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.Top) {
        Text(
            label,
            fontSize = 11.sp,
            color = LogMuted,
            modifier = Modifier.width(68.dp)
        )
        Text(
            value,
            fontSize = 11.sp,
            fontFamily = FontFamily.Monospace,
            color = LogInk,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f)
        )
    }
}
