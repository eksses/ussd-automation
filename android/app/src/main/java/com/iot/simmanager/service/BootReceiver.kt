package com.iot.simmanager.service

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.iot.simmanager.data.local.SettingsManager
import com.iot.simmanager.utils.AppLogger
import dagger.hilt.android.AndroidEntryPoint
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import javax.inject.Inject

/**
 * Restarts the gateway after reboot, OEM quick-boot, or app upgrade ONLY when
 * the operator explicitly left the service enabled. Falls back to scheduling
 * WorkManager watchdog if Android 12+ rejects direct background FGS start.
 */
@AndroidEntryPoint
class BootReceiver : BroadcastReceiver() {

    @Inject lateinit var settingsManager: SettingsManager
    @Inject lateinit var repository: com.iot.simmanager.domain.repository.UssdRepository

    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.action ?: return
        if (action !in ALLOWED_ACTIONS) return
        val pending = goAsync()
        CoroutineScope(Dispatchers.IO).launch {
            try {
                val enabled = withTimeoutOrNull(4_000L) {
                    settingsManager.serviceEnabledFlow.first()
                } ?: false
                if (enabled) {
                    val appCtx = context.applicationContext
                    AppLogger.i("BootReceiver", "Auto-starting gateway ($action)", localOnly = true)
                    BackgroundUssdService.scheduleWatchdog(appCtx)
                    try {
                        BackgroundUssdService.start(appCtx)
                    } catch (e: Exception) {
                        AppLogger.w("BootReceiver", "Deferred FGS start to watchdog: ${e.message}", localOnly = true)
                    }
                    // Catch up on SMS received while the phone was off or the app was not running.
                    runCatching { InboxCatchUp.run(appCtx, settingsManager, repository) }
                }
            } finally {
                pending.finish()
            }
        }
    }

    companion object {
        private val ALLOWED_ACTIONS = setOf(
            Intent.ACTION_BOOT_COMPLETED,
            Intent.ACTION_MY_PACKAGE_REPLACED,
            "android.intent.action.QUICKBOOT_POWERON",
            "com.htc.intent.action.QUICKBOOT_POWERON"
        )
    }
}
