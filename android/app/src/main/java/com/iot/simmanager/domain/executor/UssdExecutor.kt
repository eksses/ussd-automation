package com.iot.simmanager.domain.executor

import com.iot.simmanager.data.remote.models.UssdExecutionResult

interface UssdExecutor {
    suspend fun executeSingleShot(
        ussdCode: String,
        simSlot: Int?,
        timeoutMs: Long
    ): UssdExecutionResult
}
