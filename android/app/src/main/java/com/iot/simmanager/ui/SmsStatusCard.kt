package com.iot.simmanager.ui

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.Button
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import com.iot.simmanager.data.local.OutboxStatus
import com.iot.simmanager.domain.repository.UssdRepository
import kotlinx.coroutines.launch
import java.text.DateFormat
import java.util.Date

/**
 * Status of the SMS pipeline: permissions, last SMS, last sync, pending and failed counts,
 * warnings, and the retry / reconcile / setup actions.
 */
@Composable
fun SmsStatusCard(repository: UssdRepository, busy: (String) -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val pendingFlow = remember(repository) { repository.outboxCount(OutboxStatus.PENDING) }
    val sendingFlow = remember(repository) { repository.outboxCount(OutboxStatus.SENDING) }
    val failedFlow = remember(repository) { repository.outboxCount(OutboxStatus.FAILED) }
    val lastSentFlow = remember(repository) { repository.outboxLastSent() }
    val lastReceivedFlow = remember(repository) { repository.outboxLastReceived() }
    val pending by pendingFlow.collectAsState(initial = 0)
    val sending by sendingFlow.collectAsState(initial = 0)
    val failed by failedFlow.collectAsState(initial = 0)
    val lastSent by lastSentFlow.collectAsState(initial = null)
    val lastReceived by lastReceivedFlow.collectAsState(initial = null)

    val perms = requiredSmsPermissions(context)
    val missing = perms.filter { ContextCompat.checkSelfPermission(context, it) != PackageManager.PERMISSION_GRANTED }

    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text("SMS status", fontWeight = androidx.compose.ui.text.font.FontWeight.SemiBold)
        Text("Pending: $pending · Sending: $sending · Failed: $failed")
        Text("Last SMS received: ${formatTime(lastReceived)}")
        Text("Last sync: ${formatTime(lastSent)}")
        if (missing.isNotEmpty()) {
            Text("Missing permissions: ${missing.joinToString { it.substringAfterLast('.') }}")
        }
        if (failed > 0) {
            Text("$failed SMS could not be sent yet. They are still retried automatically.")
        }
        if (lastReceived == null) {
            Text("No SMS received yet. Check permissions and that forwarding is enabled.")
        }

        Button(
            onClick = {
                busy("Retrying queued SMS…")
                scope.launch {
                    val sent = repository.retryFailedNow()
                    busy("Sent $sent queued SMS")
                }
            },
            modifier = Modifier.fillMaxWidth()
        ) { Text("Retry queued SMS now") }

        OutlinedButton(
            onClick = {
                busy("Checking with server…")
                scope.launch {
                    val requeued = repository.reconcileWithServer()
                    busy(if (requeued == 0) "Server has all sent SMS" else "Re-queued $requeued SMS the server did not have")
                }
            },
            modifier = Modifier.fillMaxWidth()
        ) { Text("Reconcile with server") }

        OutlinedButton(
            onClick = { openBatteryExemption(context) },
            modifier = Modifier.fillMaxWidth()
        ) { Text("Allow background (battery)") }

        OutlinedButton(
            onClick = { openAutostartSettings(context) },
            modifier = Modifier.fillMaxWidth()
        ) { Text("Autostart settings (phone maker)") }
    }
}

private fun formatTime(ms: Long?): String =
    if (ms == null || ms <= 0L) "never" else DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(ms))

fun requiredSmsPermissions(context: Context): List<String> {
    val list = mutableListOf(Manifest.permission.RECEIVE_SMS, Manifest.permission.READ_SMS)
    if (Build.VERSION.SDK_INT >= 33) list.add(Manifest.permission.POST_NOTIFICATIONS)
    return list
}

private fun openBatteryExemption(context: Context) {
    val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:${context.packageName}"))
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    try {
        context.startActivity(intent)
    } catch (_: ActivityNotFoundException) {
        openAppDetails(context)
    }
}

/** Known autostart screens of common phone makers. Falls back to the app details page. */
private val autostartScreens = listOf(
    ComponentName("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity"),
    ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.startupmanager.StartupNormalAppListActivity"),
    ComponentName("com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity"),
    ComponentName("com.oppo.safe", "com.oppo.safe.permission.startup.StartupAppListActivity"),
    ComponentName("com.vivo.permissionmanager", "com.vivo.permissionmanager.activity.BgStartUpManagerActivity"),
    ComponentName("com.samsung.android.lool", "com.samsung.android.sm.ui.battery.BatteryActivity")
)

private fun openAutostartSettings(context: Context) {
    for (component in autostartScreens) {
        val intent = Intent().setComponent(component).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            context.startActivity(intent)
            return
        } catch (_: ActivityNotFoundException) {
        } catch (_: SecurityException) {
        }
    }
    openAppDetails(context)
}

private fun openAppDetails(context: Context) {
    val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    context.startActivity(intent)
}
