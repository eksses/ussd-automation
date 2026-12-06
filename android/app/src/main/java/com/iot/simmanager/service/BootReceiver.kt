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
 * Restarts the gateway after device reboot ONLY when the operator explicitly left it enabled.
 */
@AndroidEntryPoint
class BootReceiver : BroadcastReceiver() {

    @Inject lateinit var settingsManager: SettingsManager

    override fun onReceive(context: Context, intent: Intent?) {
        if (intent?.action != Intent.ACTION_BOOT_COMPLETED) return
        val pending = goAsync()
        CoroutineScope(Dispatchers.IO).launch {
            try {
                val enabled = withTimeoutOrNull(4_000L) {
                    settingsManager.serviceEnabledFlow.first()
                } ?: false
                if (enabled) {
                    AppLogger.i("BootReceiver", "Auto-starting gateway after boot", localOnly = true)
                    BackgroundUssdService.start(context.applicationContext)
                }
            } finally {
                pending.finish()
            }
        }
    }
}
