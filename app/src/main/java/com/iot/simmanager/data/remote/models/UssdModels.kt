package com.iot.simmanager.data.remote.models

import com.google.gson.annotations.SerializedName

data class UssdRequest(
    @SerializedName("execution_id") val executionId: String,
    @SerializedName("ussd_code") val ussdCode: String,
    @SerializedName("steps") val steps: List<String>?,
    @SerializedName("timeout") val timeout: Long? = 15000,
    @SerializedName("sim_slot") val simSlot: Int? = null
)

data class UssdResponse(
    @SerializedName("execution_id") val executionId: String,
    @SerializedName("status") val status: String,
    @SerializedName("response") val response: String
)
