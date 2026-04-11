package com.iot.simmanager.ussd

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.telephony.TelephonyManager
import androidx.core.app.ActivityCompat
import com.iot.simmanager.data.remote.models.UssdRequest
import com.iot.simmanager.domain.executor.UssdExecutor
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import dagger.hilt.android.qualifiers.ApplicationContext
import javax.inject.Inject
import javax.inject.Singleton

@Singleton
class TelephonyUssdExecutor @Inject constructor(
    @ApplicationContext private val context: Context
) : UssdExecutor {

    @SuppressLint("MissingPermission")
    override suspend fun execute(request: UssdRequest, callback: (String, String) -> Unit) {
        withContext(Dispatchers.Main) {
            val telephonyManager = context.getSystemService(Context.TELEPHONY_SERVICE) as TelephonyManager
            
            if (ActivityCompat.checkSelfPermission(context, Manifest.permission.CALL_PHONE) != PackageManager.PERMISSION_GRANTED) {
                callback("error", "Permission Denied: CALL_PHONE")
                return@withContext
            }

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val handler = Handler(Looper.getMainLooper())
                
                try {
                    telephonyManager.sendUssdRequest(request.ussdCode, object : TelephonyManager.UssdResponseCallback() {
                        override fun onReceiveUssdResponse(
                            telephonyManager: TelephonyManager?,
                            request: String?,
                            returnMessage: CharSequence?
                        ) {
                            callback("success", returnMessage?.toString() ?: "No message")
                        }

                        override fun onReceiveUssdResponseFailed(
                            telephonyManager: TelephonyManager?,
                            request: String?,
                            failureCode: Int
                        ) {
                            callback("failed", "Execution failed with code: $failureCode")
                        }
                    }, handler)
                } catch (e: Exception) {
                    callback("error", "Exception: ${e.message}")
                }
            } else {
                callback("error", "TelephonyUssdExecutor requires Android 8.0+")
            }
        }
    }
}
