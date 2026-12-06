package com.iot.simmanager.ui

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import androidx.core.content.ContextCompat
import com.iot.simmanager.accessibility.AccessibilityStateManager
import com.iot.simmanager.utils.DeviceTelemetry

data class PermissionSnapshot(
    val phoneAndSim: Boolean = false,
    val phoneNumbers: Boolean = false,
    val sms: Boolean = false,
    val notifications: Boolean = true,
    val accessibility: Boolean = false,
    val overlay: Boolean = false,
    val batteryUnrestricted: Boolean = false,
    val lockScreenOpen: Boolean = true
) {
    val totalCount: Int
        get() = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) 8 else 7

    val grantedCount: Int
        get() {
            var count = 0
            if (phoneAndSim) count++
            if (phoneNumbers) count++
            if (sms) count++
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && notifications) count++
            if (accessibility) count++
            if (overlay) count++
            if (batteryUnrestricted) count++
            if (lockScreenOpen) count++
            return count
        }

    val coreReady: Boolean
        get() = phoneAndSim && (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || notifications)

    val allReady: Boolean
        get() = grantedCount == totalCount
}

object PermissionsHelper {

    fun snapshot(context: Context): PermissionSnapshot {
        val hasCall = has(context, Manifest.permission.CALL_PHONE)
        val hasPhoneState = has(context, Manifest.permission.READ_PHONE_STATE)
        val hasNumbers = has(context, Manifest.permission.READ_PHONE_NUMBERS)
        val hasReceiveSms = has(context, Manifest.permission.RECEIVE_SMS)
        val hasReadSms = has(context, Manifest.permission.READ_SMS)
        val hasNotif = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            has(context, Manifest.permission.POST_NOTIFICATIONS)
        } else {
            true
        }
        val hasA11y = AccessibilityStateManager.isServiceBound.value ||
            AccessibilityStateManager.isAccessibilityEnabledInSettings(context)
        val hasOverlay = Settings.canDrawOverlays(context)
        val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
        val batteryOk = pm?.isIgnoringBatteryOptimizations(context.packageName) ?: false
        val lockOpen = !DeviceTelemetry.isDeviceSecure(context)

        return PermissionSnapshot(
            phoneAndSim = hasCall && hasPhoneState,
            phoneNumbers = hasNumbers,
            sms = hasReceiveSms && hasReadSms,
            notifications = hasNotif,
            accessibility = hasA11y,
            overlay = hasOverlay,
            batteryUnrestricted = batteryOk,
            lockScreenOpen = lockOpen
        )
    }

    private fun has(context: Context, permission: String): Boolean =
        ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED

    fun openAccessibilitySettings(context: Context) {
        context.startActivity(
            Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        )
    }

    fun openOverlaySettings(context: Context) {
        val intent = Intent(
            Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
            Uri.parse("package:${context.packageName}")
        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        runCatching { context.startActivity(intent) }.onFailure { openAppSettings(context) }
    }

    fun openBatteryOptimizationSettings(context: Context) {
        val direct = Intent(
            Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
            Uri.parse("package:${context.packageName}")
        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        runCatching { context.startActivity(direct) }.onFailure {
            runCatching {
                context.startActivity(
                    Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                )
            }.onFailure { openAppSettings(context) }
        }
    }

    fun openSecuritySettings(context: Context) {
        runCatching {
            context.startActivity(
                Intent(Settings.ACTION_SECURITY_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            )
        }.onFailure {
            runCatching {
                context.startActivity(
                    Intent(Settings.ACTION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                )
            }
        }
    }

    fun openAppSettings(context: Context) {
        context.startActivity(
            Intent(
                Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.parse("package:${context.packageName}")
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        )
    }
}
