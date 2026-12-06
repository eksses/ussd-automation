package com.iot.simmanager.utils

import android.Manifest
import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.PowerManager
import android.telephony.SubscriptionInfo
import android.telephony.SubscriptionManager
import android.telephony.TelephonyManager
import androidx.core.content.ContextCompat
import com.iot.simmanager.BuildConfig
import com.iot.simmanager.data.remote.models.DeviceInfoPayload
import com.iot.simmanager.data.remote.models.SimInfoDto
import kotlin.math.roundToInt

data class BatterySnapshot(
    val level: Int? = null,
    val isCharging: Boolean? = null,
    val tempC: Double? = null
)

data class SetupLinkData(
    val serverUrl: String,
    val deviceId: String?,
    val deviceToken: String?
)

object DeviceTelemetry {

    fun parseSetupCode(raw: String): SetupLinkData? {
        val text = raw.trim()
        if (text.isEmpty()) return null
        return try {
            val uri = Uri.parse(text)
            if (uri.scheme.equals("epa", ignoreCase = true) && uri.host.equals("setup", ignoreCase = true)) {
                val url = uri.getQueryParameter("url")?.trim().orEmpty()
                if (url.isEmpty()) return null
                SetupLinkData(
                    serverUrl = url,
                    deviceId = uri.getQueryParameter("id")?.trim()?.takeIf { it.isNotEmpty() },
                    deviceToken = uri.getQueryParameter("token")?.trim()?.takeIf { it.isNotEmpty() }
                )
            } else if (text.startsWith("http://", true) || text.startsWith("https://", true) ||
                text.startsWith("ws://", true) || text.startsWith("wss://", true)
            ) {
                SetupLinkData(serverUrl = text, deviceId = null, deviceToken = null)
            } else {
                null
            }
        } catch (_: Exception) {
            null
        }
    }

    fun collectSims(context: Context): List<SimInfoDto> {
        val hasPhoneState = ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.READ_PHONE_STATE
        ) == PackageManager.PERMISSION_GRANTED
        if (!hasPhoneState) return emptyList()

        val hasPhoneNumbers = ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.READ_PHONE_NUMBERS
        ) == PackageManager.PERMISSION_GRANTED

        return try {
            val sm = context.getSystemService(Context.TELEPHONY_SUBSCRIPTION_SERVICE) as? SubscriptionManager
                ?: return emptyList()
            @Suppress("MissingPermission")
            val active: List<SubscriptionInfo> = sm.activeSubscriptionInfoList.orEmpty()
            active.sortedBy { it.simSlotIndex }.map { info ->
                val number = if (hasPhoneNumbers || Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
                    runCatching {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                            @Suppress("MissingPermission")
                            sm.getPhoneNumber(info.subscriptionId)
                        } else {
                            @Suppress("DEPRECATION")
                            info.number.orEmpty()
                        }
                    }.getOrDefault("")
                } else {
                    ""
                }
                SimInfoDto(
                    slot = info.simSlotIndex,
                    carrier = info.carrierName?.toString()?.trim().orEmpty().ifEmpty { "SIM ${info.simSlotIndex + 1}" },
                    number = number.trim()
                )
            }
        } catch (_: Exception) {
            emptyList()
        }
    }

    fun readBatterySnapshot(context: Context): BatterySnapshot {
        return try {
            val intent = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
                ?: return BatterySnapshot()
            val level = intent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
            val scale = intent.getIntExtra(BatteryManager.EXTRA_SCALE, -1)
            val pct = if (level >= 0 && scale > 0) {
                ((level * 100f) / scale).toInt().coerceIn(0, 100)
            } else {
                null
            }
            val status = intent.getIntExtra(BatteryManager.EXTRA_STATUS, -1)
            val plugged = intent.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0)
            val charging = if (status == -1 && plugged == 0) {
                null
            } else {
                plugged != 0 ||
                    status == BatteryManager.BATTERY_STATUS_CHARGING ||
                    status == BatteryManager.BATTERY_STATUS_FULL
            }
            val rawTemp = intent.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, Int.MIN_VALUE)
            val tempC = if (rawTemp != Int.MIN_VALUE && rawTemp > -200 && rawTemp < 1000) {
                ((rawTemp / 10.0) * 10.0).roundToInt() / 10.0
            } else {
                null
            }
            BatterySnapshot(level = pct, isCharging = charging, tempC = tempC)
        } catch (_: Exception) {
            BatterySnapshot()
        }
    }

    fun readBattery(context: Context): Pair<Int?, Boolean?> {
        val snap = readBatterySnapshot(context)
        return snap.level to snap.isCharging
    }

    fun readSignalLevel(context: Context): Int? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) return null
        val hasPhoneState = ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.READ_PHONE_STATE
        ) == PackageManager.PERMISSION_GRANTED
        if (!hasPhoneState) return null
        return try {
            val tm = context.getSystemService(Context.TELEPHONY_SERVICE) as? TelephonyManager
            tm?.signalStrength?.level?.coerceIn(0, 4)
        } catch (_: Exception) {
            null
        }
    }

    fun isScreenOn(context: Context): Boolean? {
        return try {
            val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
            pm?.isInteractive
        } catch (_: Exception) {
            null
        }
    }

    fun isKeyguardLocked(context: Context): Boolean? {
        return try {
            val km = context.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
            km?.isKeyguardLocked
        } catch (_: Exception) {
            null
        }
    }

    fun isDeviceSecure(context: Context): Boolean {
        return try {
            val km = context.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
            km?.isDeviceSecure ?: false
        } catch (_: Exception) {
            false
        }
    }

    fun buildDeviceInfo(
        context: Context,
        queueSize: Int,
        configVersion: Int? = null,
        includeSims: Boolean = true
    ): DeviceInfoPayload {
        val bat = readBatterySnapshot(context)
        val signal = readSignalLevel(context)
        val modelName = listOfNotNull(
            Build.MANUFACTURER?.takeIf { it.isNotBlank() },
            Build.MODEL?.takeIf { it.isNotBlank() }
        ).joinToString(" ").ifBlank { null }

        return DeviceInfoPayload(
            type = "DEVICE_INFO",
            sims = if (includeSims) collectSims(context) else null,
            batteryLevel = bat.level,
            isCharging = bat.isCharging,
            batteryTempC = bat.tempC,
            signalLevel = signal,
            isScreenOn = isScreenOn(context),
            isLocked = isKeyguardLocked(context),
            isDeviceSecure = isDeviceSecure(context),
            queueSize = queueSize.coerceAtLeast(0),
            configVersion = configVersion,
            model = modelName,
            appVersion = BuildConfig.VERSION_NAME
        )
    }
}
