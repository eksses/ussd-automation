package com.iot.simmanager.service

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.ActivityCompat
import androidx.core.app.NotificationCompat
import com.google.gson.Gson
import com.iot.simmanager.data.local.SettingsManager
import com.iot.simmanager.data.remote.WebSocketClient
import com.iot.simmanager.domain.repository.UssdRepository
import com.iot.simmanager.ussd.TelephonyUssdExecutor
import com.iot.simmanager.utils.AppLogger
import dagger.hilt.android.AndroidEntryPoint
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import javax.inject.Inject

@AndroidEntryPoint
class BackgroundUssdService : Service() {

    @Inject lateinit var webSocketClient: WebSocketClient
    @Inject lateinit var settingsManager: SettingsManager
    @Inject lateinit var ussdRepository: UssdRepository
    @Inject lateinit var telephonyExecutor: TelephonyUssdExecutor
    @Inject lateinit var accessibilityStateManager: com.iot.simmanager.accessibility.AccessibilityStateManager
    @Inject lateinit var logger: AppLogger
    @Inject lateinit var gson: Gson

    private val job = SupervisorJob()
    private val scope = CoroutineScope(Dispatchers.IO + job)

    private var wakeLock: PowerManager.WakeLock? = null

    override fun onCreate() {
        super.onCreate()
        val powerManager = getSystemService(Context.POWER_SERVICE) as PowerManager
        // FULL WakeLock with no timeout - holds CPU even when screen is OFF
        wakeLock = powerManager.newWakeLock(
            PowerManager.PARTIAL_WAKE_LOCK,
            "IotSimManager::FullWakelock"
        )
        wakeLock?.acquire() // No timeout - permanent until service stops

        startForeground(1, createNotification())
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        scope.launch {
            val enabled = settingsManager.serviceEnabledFlow.first()
            if (!enabled) { stopSelf(); return@launch }

            val url = settingsManager.backendUrlFlow.first()
            val token = settingsManager.authTokenFlow.first()

            webSocketClient.connect(url, token)

            // After connecting, push device SIM info to server so dashboard knows what SIMs exist
            delay(1500) // Brief wait for socket handshake
            pushSimInfoToServer()

            webSocketClient.requestsFlow.collect { request ->
                logger.d("BackgroundService", "Received USSD request: ${request.executionId} code=${request.ussdCode} sim=${request.simSlot}")

                val exMethod = settingsManager.executionMethodFlow.first()

                if (exMethod == "TELEPHONY") {
                    telephonyExecutor.execute(request) { status, text ->
                        logger.d("BackgroundService", "TELEPHONY result: $status | $text")
                        scope.launch {
                            ussdRepository.saveAndSendResult(request.executionId, status, text, token)
                        }
                    }
                } else {
                    // ACCESSIBILITY MODE - pops open dialer visibly on screen
                    accessibilityStateManager.startSession(request)

                    // CRITICAL FIX: Do NOT Uri.encode the USSD code - it breaks *121# into *121%23
                    // Use raw tel: URI directly so Android dialer receives it correctly
                    val rawUssd = request.ussdCode
                    val ussdUri = android.net.Uri.parse("tel:$rawUssd")
                    val ussdIntent = Intent(Intent.ACTION_CALL, ussdUri).apply {
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }

                    logger.d("BackgroundService", "Firing ACCESSIBILITY dialer: $rawUssd")

                    try {
                        startActivity(ussdIntent)
                    } catch (e: Exception) {
                        logger.e("BackgroundService", "Dialer failed: ${e.message}")
                        scope.launch {
                            ussdRepository.saveAndSendResult(
                                request.executionId, "error",
                                "Dialer launch failed: ${e.message}", token
                            )
                        }
                    }
                }
            }
        }
        return START_STICKY
    }

    /**
     * Pushes device SIM card info to backend so dashboard can show real SIM names.
     * Only runs if READ_PHONE_STATE permission is granted.
     */
    private fun pushSimInfoToServer() {
        if (ActivityCompat.checkSelfPermission(this, android.Manifest.permission.READ_PHONE_STATE)
            != PackageManager.PERMISSION_GRANTED) return

        try {
            val sims = mutableListOf<Map<String, Any>>()
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP_MR1) {
                val subManager = getSystemService(Context.TELEPHONY_SUBSCRIPTION_SERVICE)
                        as android.telephony.SubscriptionManager
                subManager.activeSubscriptionInfoList?.forEach { sub ->
                    sims.add(mapOf(
                        "slot" to sub.simSlotIndex,
                        "carrier" to (sub.carrierName?.toString() ?: "Unknown"),
                        "number" to (sub.number ?: "")
                    ))
                }
            }

            val payload = mapOf(
                "type" to "DEVICE_INFO",
                "sims" to sims
            )
            webSocketClient.sendPayload(gson.toJson(payload))
            logger.d("BackgroundService", "Pushed SIM info to server: $sims")
        } catch (e: Exception) {
            logger.e("BackgroundService", "Failed to push SIM info", e)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        super.onDestroy()
        job.cancel()
        webSocketClient.disconnect()
        if (wakeLock?.isHeld == true) wakeLock?.release()
    }

    private fun createNotification(): Notification {
        val channelId = "ussd_bg_channel"
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                channelId,
                "USSD Background Service",
                NotificationManager.IMPORTANCE_HIGH // HIGH keeps it sticky and alive
            )
            channel.setShowBadge(true)
            val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            manager.createNotificationChannel(channel)
        }
        return NotificationCompat.Builder(this, channelId)
            .setContentTitle("IoT SIM Manager Active")
            .setContentText("Listening for USSD tasks...")
            .setSmallIcon(android.R.drawable.sym_def_app_icon)
            .setPriority(NotificationCompat.PRIORITY_MAX) // Prevent OS from killing it
            .setOngoing(true) // Cannot be dismissed by user
            .build()
    }
}
