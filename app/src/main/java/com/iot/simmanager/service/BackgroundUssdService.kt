package com.iot.simmanager.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import com.iot.simmanager.data.local.SettingsManager
import com.iot.simmanager.data.remote.WebSocketClient
import com.iot.simmanager.domain.repository.UssdRepository
import com.iot.simmanager.ussd.TelephonyUssdExecutor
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

    private val job = SupervisorJob()
    private val scope = CoroutineScope(Dispatchers.IO + job)
    
    private var wakeLock: PowerManager.WakeLock? = null

    override fun onCreate() {
        super.onCreate()
        val powerManager = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = powerManager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "IotSimManager::Wakelock")
        wakeLock?.acquire(10*60*1000L /*10 minutes*/)
        
        startForeground(1, createNotification())
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        scope.launch {
            val enabled = settingsManager.serviceEnabledFlow.first()
            if (!enabled) {
                stopSelf()
                return@launch
            }

            val url = settingsManager.backendUrlFlow.first()
            val token = settingsManager.authTokenFlow.first()

            webSocketClient.connect(url, token)

            webSocketClient.requestsFlow.collect { request ->
                Log.d("BackgroundService", "Received request: ${request.executionId}")
                val exMethod = settingsManager.executionMethodFlow.first()
                if (exMethod == "TELEPHONY") {
                    telephonyExecutor.execute(request) { status, text ->
                        scope.launch {
                            ussdRepository.saveAndSendResult(request.executionId, status, text, token)
                        }
                    }
                } else {
                    // Update state manager so Accessibility understands the session context
                    accessibilityStateManager.startSession(request)
                    
                    val ussdIntent = Intent(Intent.ACTION_CALL)
                    ussdIntent.data = android.net.Uri.parse("tel:" + android.net.Uri.encode(request.ussdCode))
                    ussdIntent.flags = Intent.FLAG_ACTIVITY_NEW_TASK
                    
                    try {
                        startActivity(ussdIntent)
                    } catch(e: Exception) {
                        scope.launch {
                            ussdRepository.saveAndSendResult(request.executionId, "error", "Call Intent fail: ${e.message}", token)
                        }
                    }
                }
            }
        }
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        super.onDestroy()
        job.cancel()
        webSocketClient.disconnect()
        wakeLock?.release()
    }

    private fun createNotification(): Notification {
        val channelId = "ussd_bg_channel"
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(channelId, "USSD Background Service", NotificationManager.IMPORTANCE_LOW)
            val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            manager.createNotificationChannel(channel)
        }
        return NotificationCompat.Builder(this, channelId)
            .setContentTitle("IoT SIM Manager Active")
            .setContentText("Listening for USSD tasks...")
            .setSmallIcon(android.R.drawable.sym_def_app_icon)
            .build()
    }
}
