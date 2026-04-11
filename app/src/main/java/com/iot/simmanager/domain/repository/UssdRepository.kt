package com.iot.simmanager.domain.repository

import com.iot.simmanager.data.local.UssdResultDao
import com.iot.simmanager.data.local.UssdResultEntity
import com.iot.simmanager.data.remote.BackendApi
import com.iot.simmanager.data.remote.models.UssdResponse
import javax.inject.Inject
import javax.inject.Singleton

@Singleton
class UssdRepository @Inject constructor(
    private val resultDao: UssdResultDao,
    private val backendApi: BackendApi
) {

    suspend fun saveAndSendResult(executionId: String, status: String, text: String, token: String) {
        // Save locally first
        resultDao.insertResult(UssdResultEntity(executionId, status, text))
        
        // Try sending to backend
        try {
            val response = backendApi.submitResponse(
                token = "Bearer $token",
                response = UssdResponse(executionId, status, text)
            )
            if (response.isSuccessful) {
                resultDao.markAsSynced(executionId)
            }
        } catch (e: Exception) {
            // Leave as unsynced for WorkManager watchdog to pickup
        }
    }
}
