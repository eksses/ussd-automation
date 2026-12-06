package com.iot.simmanager.ui

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Telephony
import android.telephony.SubscriptionManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.ArrowBack
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.Sms
import androidx.compose.material.icons.rounded.Sync
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import com.iot.simmanager.service.BackgroundUssdService
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

private val SmsPageBg = Color(0xFFF4F6F8)
private val SmsCardBg = Color(0xFFFFFFFF)
private val SmsHairline = Color(0xFFE2E8F0)
private val SmsInk = Color(0xFF0F172A)
private val SmsMuted = Color(0xFF64748B)
private val SmsGreen = Color(0xFF059669)
private val SmsBlue = Color(0xFF2563EB)

private val OTP_PATTERN = Regex(
    """\b(?:otp|code|pin|verification|verify|passcode|token)[^\d]{0,16}(\d{4,8})\b|\b(\d{4,8})\b(?=\s+(?:is your|is the|verification|otp|code))""",
    RegexOption.IGNORE_CASE
)

data class PhoneSmsItem(
    val id: Long,
    val sender: String,
    val body: String,
    val timestamp: Long,
    val type: Int, // 1 = inbox, 2 = sent
    val simSlot: Int?
)

fun extractSmsOtp(body: String): String? {
    val m = OTP_PATTERN.find(body) ?: return null
    return m.groupValues.getOrNull(1)?.takeIf { it.isNotEmpty() }
        ?: m.groupValues.getOrNull(2)?.takeIf { it.isNotEmpty() }
}

fun readPhoneSmsList(context: Context, maxRows: Int = 500, box: String = "inbox"): List<PhoneSmsItem> {
    if (ContextCompat.checkSelfPermission(context, Manifest.permission.READ_SMS) !=
        PackageManager.PERMISSION_GRANTED
    ) {
        return emptyList()
    }

    val subToSlot = HashMap<Int, Int>()
    if (ContextCompat.checkSelfPermission(context, Manifest.permission.READ_PHONE_STATE) ==
        PackageManager.PERMISSION_GRANTED
    ) {
        runCatching {
            val subMgr = context.getSystemService(Context.TELEPHONY_SUBSCRIPTION_SERVICE) as? SubscriptionManager
            @Suppress("MissingPermission")
            subMgr?.activeSubscriptionInfoList.orEmpty().forEach { info ->
                if (info.simSlotIndex in 0..3) subToSlot[info.subscriptionId] = info.simSlotIndex
            }
        }
    }

    val uri = when (box) {
        "sent" -> Uri.parse("content://sms/sent")
        "all" -> Uri.parse("content://sms")
        else -> Uri.parse("content://sms/inbox")
    }

    val out = ArrayList<PhoneSmsItem>(minOf(maxRows, 128))
    runCatching {
        val projection = arrayOf(
            Telephony.Sms._ID,
            Telephony.Sms.ADDRESS,
            Telephony.Sms.BODY,
            Telephony.Sms.DATE,
            Telephony.Sms.TYPE,
            Telephony.Sms.SUBSCRIPTION_ID
        )
        context.contentResolver.query(
            uri,
            projection,
            null,
            null,
            "${Telephony.Sms.DATE} DESC"
        )?.use { cursor ->
            val idIdx = cursor.getColumnIndex(Telephony.Sms._ID)
            val addrIdx = cursor.getColumnIndex(Telephony.Sms.ADDRESS)
            val bodyIdx = cursor.getColumnIndex(Telephony.Sms.BODY)
            val dateIdx = cursor.getColumnIndex(Telephony.Sms.DATE)
            val typeIdx = cursor.getColumnIndex(Telephony.Sms.TYPE)
            val subIdx = cursor.getColumnIndex(Telephony.Sms.SUBSCRIPTION_ID)
            while (cursor.moveToNext() && out.size < maxRows) {
                val id = if (idIdx >= 0) cursor.getLong(idIdx) else out.size.toLong()
                val sender = if (addrIdx >= 0) cursor.getString(addrIdx).orEmpty().ifBlank { "Unknown" } else "Unknown"
                val body = if (bodyIdx >= 0) cursor.getString(bodyIdx).orEmpty() else ""
                val date = if (dateIdx >= 0) cursor.getLong(dateIdx) else 0L
                val type = if (typeIdx >= 0) cursor.getInt(typeIdx) else 1
                val slot = if (subIdx >= 0) subToSlot[cursor.getInt(subIdx)] else null
                if (body.isNotBlank()) {
                    out.add(PhoneSmsItem(id, sender, body, date, type, slot))
                }
            }
        }
    }
    return out
}

fun countPhoneInboxSms(context: Context): Int {
    if (ContextCompat.checkSelfPermission(context, Manifest.permission.READ_SMS) !=
        PackageManager.PERMISSION_GRANTED
    ) {
        return 0
    }
    return runCatching {
        context.contentResolver.query(
            Uri.parse("content://sms/inbox"),
            arrayOf(Telephony.Sms._ID),
            null,
            null,
            null
        )?.use { it.count } ?: 0
    }.getOrDefault(0)
}

@Composable
fun SmsInboxScreen(onBack: () -> Unit) {
    val context = LocalContext.current
    val clipboard = LocalClipboardManager.current
    val scope = rememberCoroutineScope()
    val syncState by BackgroundUssdService.smsSyncState.collectAsState()

    var hasPerm by remember {
        mutableStateOf(
            ContextCompat.checkSelfPermission(context, Manifest.permission.READ_SMS) ==
                PackageManager.PERMISSION_GRANTED
        )
    }
    var box by remember { mutableStateOf("inbox") } // inbox | sent | all
    var query by remember { mutableStateOf("") }
    var loading by remember { mutableStateOf(false) }
    var messages by remember { mutableStateOf<List<PhoneSmsItem>>(emptyList()) }
    var selected by remember { mutableStateOf<PhoneSmsItem?>(null) }
    var toastMsg by remember { mutableStateOf<String?>(null) }

    val reload = { targetBox: String ->
        if (hasPerm) {
            scope.launch {
                loading = true
                messages = withContext(Dispatchers.IO) {
                    readPhoneSmsList(context, maxRows = 1000, box = targetBox)
                }
                loading = false
            }
        }
    }

    val permLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { grants ->
        hasPerm = grants[Manifest.permission.READ_SMS] == true ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.READ_SMS) ==
            PackageManager.PERMISSION_GRANTED
        if (hasPerm) reload(box)
    }

    LaunchedEffect(hasPerm, box) {
        if (hasPerm) reload(box)
    }

    val filtered = remember(messages, query) {
        val q = query.trim().lowercase()
        if (q.isEmpty()) messages
        else messages.filter {
            it.sender.lowercase().contains(q) || it.body.lowercase().contains(q)
        }
    }

    val shortFmt = remember { SimpleDateFormat("MMM d, HH:mm", Locale.getDefault()) }
    val fullFmt = remember { SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.getDefault()) }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(SmsPageBg)
            .statusBarsPadding()
            .navigationBarsPadding()
    ) {
        // Header
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(SmsCardBg)
                .padding(horizontal = 8.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            IconButton(onClick = onBack) {
                Icon(Icons.Rounded.ArrowBack, contentDescription = "Back", tint = SmsInk)
            }
            Column(modifier = Modifier.weight(1f)) {
                Text("SMS Box", fontSize = 17.sp, fontWeight = FontWeight.Bold, color = SmsInk)
                Text(
                    if (!hasPerm) "Permission required" else "${filtered.size} messages on phone",
                    fontSize = 11.sp,
                    color = SmsMuted
                )
            }
            if (hasPerm) {
                IconButton(onClick = { reload(box) }, enabled = !loading) {
                    Icon(Icons.Rounded.Refresh, contentDescription = "Reload", tint = SmsMuted)
                }
                Button(
                    onClick = {
                        BackgroundUssdService.syncAllSms(context)
                        toastMsg = "Syncing all inbox SMS to server…"
                    },
                    enabled = !syncState.syncing,
                    colors = ButtonDefaults.buttonColors(containerColor = SmsInk),
                    shape = RoundedCornerShape(10.dp),
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 0.dp),
                    modifier = Modifier.height(34.dp).padding(end = 6.dp)
                ) {
                    Icon(Icons.Rounded.Sync, null, modifier = Modifier.size(14.dp))
                    Spacer(Modifier.width(4.dp))
                    Text(
                        if (syncState.syncing) "Syncing…" else "Sync All",
                        fontSize = 11.sp,
                        fontWeight = FontWeight.SemiBold
                    )
                }
            }
        }

        // Sync progress banner
        if (syncState.syncing || !syncState.lastMessage.isNullOrBlank() || toastMsg != null) {
            Surface(
                color = if (syncState.syncing) Color(0xFFEFF6FF) else Color(0xFFECFDF5),
                modifier = Modifier.fillMaxWidth()
            ) {
                Column(modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp)) {
                    val label = when {
                        syncState.syncing && syncState.totalCount > 0 ->
                            "Uploading SMS: ${syncState.syncedCount} / ${syncState.totalCount}…"
                        syncState.syncing -> "Scanning phone SMS inbox…"
                        !syncState.lastMessage.isNullOrBlank() -> syncState.lastMessage.orEmpty()
                        else -> toastMsg.orEmpty()
                    }
                    Text(
                        label,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Medium,
                        color = if (syncState.syncing) SmsBlue else SmsGreen
                    )
                    if (syncState.syncing) {
                        Spacer(Modifier.height(4.dp))
                        if (syncState.totalCount > 0) {
                            LinearProgressIndicator(
                                progress = (syncState.syncedCount.toFloat() / syncState.totalCount.toFloat()).coerceIn(0f, 1f),
                                color = SmsBlue,
                                trackColor = Color(0xFFDBEAFE),
                                modifier = Modifier.fillMaxWidth().height(3.dp).clip(RoundedCornerShape(2.dp))
                            )
                        } else {
                            LinearProgressIndicator(
                                color = SmsBlue,
                                trackColor = Color(0xFFDBEAFE),
                                modifier = Modifier.fillMaxWidth().height(3.dp).clip(RoundedCornerShape(2.dp))
                            )
                        }
                    }
                }
            }
        }

        if (!hasPerm) {
            Column(
                modifier = Modifier.fillMaxSize().padding(32.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center
            ) {
                Box(
                    modifier = Modifier.size(56.dp).clip(CircleShape).background(Color(0xFFE2E8F0)),
                    contentAlignment = Alignment.Center
                ) {
                    Icon(Icons.Rounded.Sms, null, tint = SmsInk, modifier = Modifier.size(26.dp))
                }
                Spacer(Modifier.height(14.dp))
                Text("Allow SMS Access", fontSize = 16.sp, fontWeight = FontWeight.Bold, color = SmsInk)
                Spacer(Modifier.height(6.dp))
                Text(
                    "Grant Read SMS permission to view messages here and sync them to your EPA dashboard.",
                    fontSize = 13.sp,
                    color = SmsMuted
                )
                Spacer(Modifier.height(16.dp))
                Button(
                    onClick = {
                        permLauncher.launch(
                            arrayOf(Manifest.permission.READ_SMS, Manifest.permission.RECEIVE_SMS)
                        )
                    },
                    colors = ButtonDefaults.buttonColors(containerColor = SmsInk),
                    shape = RoundedCornerShape(12.dp)
                ) {
                    Text("Allow SMS Permission", fontWeight = FontWeight.SemiBold)
                }
            }
        } else {
            Column(
                modifier = Modifier.fillMaxSize().padding(horizontal = 16.dp, vertical = 10.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                // Search field
                OutlinedTextField(
                    value = query,
                    onValueChange = { query = it },
                    placeholder = { Text("Search sender, OTP, text…", fontSize = 13.sp) },
                    leadingIcon = { Icon(Icons.Rounded.Search, null, tint = SmsMuted, modifier = Modifier.size(18.dp)) },
                    trailingIcon = {
                        if (query.isNotEmpty()) {
                            IconButton(onClick = { query = "" }) {
                                Icon(Icons.Rounded.Close, contentDescription = "Clear", tint = SmsMuted, modifier = Modifier.size(16.dp))
                            }
                        }
                    },
                    singleLine = true,
                    shape = RoundedCornerShape(12.dp),
                    modifier = Modifier.fillMaxWidth()
                )

                // Folder tabs: Inbox / Sent / All
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    listOf("inbox" to "Inbox", "sent" to "Sent", "all" to "All").forEach { (id, label) ->
                        val active = box == id
                        Surface(
                            color = if (active) SmsInk else SmsCardBg,
                            shape = RoundedCornerShape(999.dp),
                            border = BorderStroke(1.dp, if (active) SmsInk else SmsHairline),
                            modifier = Modifier.clickable { box = id }
                        ) {
                            Text(
                                label,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Medium,
                                color = if (active) Color.White else SmsMuted,
                                modifier = Modifier.padding(horizontal = 14.dp, vertical = 6.dp)
                            )
                        }
                    }
                }

                // SMS list
                if (loading && messages.isEmpty()) {
                    Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        CircularProgressIndicator(color = SmsInk, strokeWidth = 2.dp)
                    }
                } else if (filtered.isEmpty()) {
                    Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        Text(
                            if (query.isNotBlank()) "No matching SMS" else "No SMS messages found",
                            fontSize = 13.sp,
                            color = SmsMuted
                        )
                    }
                } else {
                    LazyColumn(
                        modifier = Modifier.fillMaxSize(),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                        contentPadding = PaddingValues(bottom = 16.dp)
                    ) {
                        items(filtered, key = { it.id }) { item ->
                            val otp = remember(item.body) { extractSmsOtp(item.body) }
                            val dateLabel = remember(item.timestamp) {
                                if (item.timestamp > 0L) shortFmt.format(Date(item.timestamp)) else ""
                            }
                            Surface(
                                color = SmsCardBg,
                                shape = RoundedCornerShape(12.dp),
                                border = BorderStroke(1.dp, SmsHairline),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clickable { selected = item }
                            ) {
                                Column(modifier = Modifier.padding(12.dp)) {
                                    Row(verticalAlignment = Alignment.CenterVertically) {
                                        Text(
                                            item.sender,
                                            fontSize = 13.sp,
                                            fontWeight = FontWeight.SemiBold,
                                            color = SmsInk,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                            modifier = Modifier.weight(1f)
                                        )
                                        if (item.type == 2) {
                                            Text(
                                                "Sent",
                                                fontSize = 10.sp,
                                                color = SmsMuted,
                                                modifier = Modifier.padding(end = 6.dp)
                                            )
                                        }
                                        item.simSlot?.let { s ->
                                            Text(
                                                "SIM ${s + 1}",
                                                fontSize = 10.sp,
                                                color = SmsMuted,
                                                modifier = Modifier.padding(end = 6.dp)
                                            )
                                        }
                                        Text(dateLabel, fontSize = 10.sp, color = SmsMuted)
                                    }
                                    Spacer(Modifier.height(4.dp))
                                    Text(
                                        item.body,
                                        fontSize = 12.sp,
                                        lineHeight = 17.sp,
                                        color = SmsMuted,
                                        maxLines = 3,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                    if (otp != null) {
                                        Spacer(Modifier.height(6.dp))
                                        Surface(
                                            color = Color(0xFFEFF6FF),
                                            shape = RoundedCornerShape(999.dp),
                                            border = BorderStroke(1.dp, Color(0xFFBFDBFE)),
                                            modifier = Modifier.clickable {
                                                clipboard.setText(AnnotatedString(otp))
                                                toastMsg = "Copied OTP $otp"
                                            }
                                        ) {
                                            Text(
                                                "Copy OTP $otp",
                                                fontSize = 11.sp,
                                                fontFamily = FontFamily.Monospace,
                                                fontWeight = FontWeight.SemiBold,
                                                color = SmsBlue,
                                                modifier = Modifier.padding(horizontal = 10.dp, vertical = 3.dp)
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // Full SMS reader dialog
    selected?.let { item ->
        val otp = remember(item.body) { extractSmsOtp(item.body) }
        AlertDialog(
            onDismissRequest = { selected = null },
            title = {
                Column {
                    Text(item.sender, fontSize = 16.sp, fontWeight = FontWeight.Bold)
                    val meta = listOfNotNull(
                        if (item.type == 2) "Sent" else "Inbox",
                        item.simSlot?.let { "SIM ${it + 1}" },
                        if (item.timestamp > 0L) fullFmt.format(Date(item.timestamp)) else null
                    ).joinToString(" · ")
                    Text(meta, fontSize = 11.sp, color = SmsMuted)
                }
            },
            text = {
                Text(
                    item.body,
                    fontSize = 13.sp,
                    lineHeight = 19.sp,
                    color = SmsInk
                )
            },
            confirmButton = {
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    if (otp != null) {
                        TextButton(onClick = {
                            clipboard.setText(AnnotatedString(otp))
                            toastMsg = "Copied OTP $otp"
                            selected = null
                        }) {
                            Text("Copy $otp", color = SmsBlue, fontWeight = FontWeight.SemiBold)
                        }
                    }
                    Button(
                        onClick = {
                            clipboard.setText(AnnotatedString(item.body))
                            toastMsg = "Message copied"
                            selected = null
                        },
                        colors = ButtonDefaults.buttonColors(containerColor = SmsInk)
                    ) {
                        Icon(Icons.Rounded.ContentCopy, null, modifier = Modifier.size(14.dp))
                        Spacer(Modifier.width(4.dp))
                        Text("Copy")
                    }
                }
            },
            dismissButton = {
                TextButton(onClick = { selected = null }) {
                    Text("Close")
                }
            }
        )
    }
}
