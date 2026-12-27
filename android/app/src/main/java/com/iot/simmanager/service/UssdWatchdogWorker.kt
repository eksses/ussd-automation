package com.iot.simmanager.service

import android.content.Context
import androidx.hilt.work.HiltWorker
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import com.iot.simmanager.data.local.SettingsManager
import com.iot.simmanager.domain.repository.UssdRepository
import com.iot.simmanager.utils.AppLogger
import dagger.assisted.Assisted
import dagger.assisted.AssistedInject
import kotlinx.coroutines.flow.first

/**
 * Lightweight 15-minute WorkManager watchdog:
 * - Restarts BackgroundUssdService only if the user opted in (`serviceEnabled == true`)
 *   and the OS previously evicted the process.
 * - Flushes any unsynced Room USSD results.
 */
@HiltWorker
class UssdWatchdogWorker @AssistedInject constructor(
    @Assisted appContext: Context,
    @Assisted params: WorkerParameters,
    private val settingsManager: SettingsManager,
    private val repository: UssdRepository
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        val enabled = settingsManager.serviceEnabledFlow.first()
        if (!enabled) {
            BackgroundUssdService.cancelWatchdog(applicationContext)
            return Result.success()
        }

        runCatching { repository.flushUnsyncedResponses() }
        // Payment SMS queued during outages must also drain without waiting for a USSD run.
        runCatching { repository.flushPendingSms() }
        // Reconcile sent SMS with the server every 6 hours (re-queues anything the server lost).
        val nowMs = System.currentTimeMillis()
        if (nowMs - settingsManager.getLastReconcileAt() > 6L * 60 * 60 * 1000) {
            runCatching { repository.reconcileWithServer() }
            settingsManager.setLastReconcileAt(nowMs)
        }
        // Inbox catch-up with a 2-hour overlap, so no SMS is skipped if the receiver missed it.
        runCatching { com.iot.simmanager.service.InboxCatchUp.run(applicationContext, settingsManager, repository) }

        if (!BackgroundUssdService.isServiceRunning.value) {
            AppLogger.i("Watchdog", "Service was stopped by OS — restarting", localOnly = true)
            runCatching { BackgroundUssdService.start(applicationContext) }
        }
        return Result.success()
    }
}
