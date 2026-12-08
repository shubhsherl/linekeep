package com.microorganics.calltracker

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.widget.Toast
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.URL
import java.time.Instant
import java.time.format.DateTimeFormatter
import java.util.Locale
import javax.net.ssl.HttpsURLConnection

// ---- Wire shapes and parsing ----------------------------------------------------------------------------------------

/** One AI agent call (placed or received), as scoped to the signed-in employee (a manager's team, when chosen). */
internal data class AiCallItem(
    val id: String,
    val agentName: String,
    val customerId: String?,
    val customerName: String?,
    val phone: String?,
    val direction: String,
    val status: String,
    val outcome: String?,
    val durationSeconds: Int?,
    val requestedAt: Long,
    val hasRecording: Boolean,
)

internal data class AiCallDetail(val item: AiCallItem, val summary: String?, val transcript: String?)

internal fun parseAiCall(json: JSONObject): AiCallItem? {
    val id = json.optionalString("id") ?: return null
    val requestedAt = json.optionalTime("requestedAt") ?: return null
    val customer = json.optJSONObject("customer")
    val recording = json.optJSONObject("recording")
    return AiCallItem(
        id = id,
        agentName = json.optionalString("agentName").orEmpty().ifEmpty { "AI agent" },
        customerId = customer?.optionalString("id"),
        customerName = customer?.optionalString("name"),
        phone = json.optionalString("phone"),
        direction = json.optionalString("direction") ?: "placed",
        status = json.optionalString("status") ?: "other",
        outcome = json.optionalString("outcome"),
        durationSeconds = (json.opt("durationSeconds") as? Number)?.toInt(),
        requestedAt = requestedAt,
        hasRecording = json.optBoolean("hasRecording", false) || recording != null,
    )
}

internal fun parseAiCallDetail(json: JSONObject): AiCallDetail? {
    val item = parseAiCall(json) ?: return null
    return AiCallDetail(item = item, summary = json.optionalString("summary"), transcript = json.optionalString("transcript"))
}

internal fun AiCallItem.title(): String = customerName ?: phone ?: "Unknown number"

internal fun aiCallStatusLabel(status: String): String = when (status) {
    "queued" -> "Queued"
    "in_progress" -> "In progress"
    "completed" -> "Completed"
    "failed" -> "Failed"
    "no_answer" -> "No answer"
    "busy" -> "Busy"
    else -> "Other"
}

// ---- Transport -------------------------------------------------------------------------------------------------------

/** What `GET .../voice/calls/{id}/recording` answers with: our own stored copy, or a vendor link that may expire. */
internal sealed interface CallRecording {
    data class Hosted(val bytes: ByteArray, val mimeType: String) : CallRecording
    data class External(val url: String) : CallRecording
}

/**
 * Read-only calls for the signed-in employee's own AI voice calls (a manager's team, when chosen). Called only from an
 * IO dispatcher. Same transport rules as [DeviceApi]: HTTPS only, no redirects, no logging.
 */
internal class VoiceApi(private val server: () -> String?) {

    fun calls(enrollment: Enrollment, employeeId: String?, cursor: String?, limit: Int = PAGE_SIZE): Page<AiCallItem> =
        parsePage(
            get("/v1/device/voice/calls" + queryString("employeeId" to employeeId, "cursor" to cursor, "limit" to limit.toString()), enrollment.token),
            ::parseAiCall,
        )

    fun callDetail(enrollment: Enrollment, callId: String): AiCallDetail =
        get("/v1/device/voice/calls/${Uri.encode(callId)}", enrollment.token).optJSONObject("call")?.let(::parseAiCallDetail)
            ?: throw IOException("Malformed AI call response")

    /** A JSON body means a vendor link ([CallRecording.External]); anything else is the recording's own bytes. */
    fun recording(enrollment: Enrollment, callId: String): CallRecording {
        val connection = secureConnection((server() ?: throw ServerNotSet()) + "/v1/device/voice/calls/${Uri.encode(callId)}/recording")
        try {
            connection.requestMethod = "GET"
            connection.setRequestProperty("Accept", "audio/*, application/json")
            connection.setRequestProperty("Authorization", "Bearer ${enrollment.token}")
            connection.readTimeout = 30_000
            val status = connection.responseCode
            if (status !in 200..299) throw failure(status, connection)
            val contentType = connection.contentType?.substringBefore(';')?.trim()?.lowercase().orEmpty()
            if (contentType == "application/json") {
                val json = connection.inputStream.bufferedReader().use { it.readText().ifBlank { "{}" }.let(::JSONObject) }
                val url = json.optionalString("url")?.takeIf { it.startsWith("https://") } ?: throw IOException("Malformed recording response")
                return CallRecording.External(url)
            }
            if (connection.contentLengthLong > MAX_MEDIA_BYTES) throw MediaTooLarge()
            val bytes = connection.inputStream.use { input ->
                val declared = connection.contentLength
                if (declared > 0) {
                    // Known size: one exact array, no growing buffer and no final copy (a 25 MB file otherwise peaks near 75 MB).
                    val data = ByteArray(declared)
                    var filled = 0
                    while (filled < declared) {
                        val count = input.read(data, filled, declared - filled)
                        if (count < 0) throw IOException("Recording download was cut short")
                        filled += count
                    }
                    if (input.read() >= 0) throw IOException("Recording is longer than announced")
                    data
                } else {
                    val out = ByteArrayOutputStream(64 * 1024)
                    val buffer = ByteArray(32 * 1024)
                    while (true) {
                        val count = input.read(buffer)
                        if (count < 0) break
                        if (out.size() + count > MAX_MEDIA_BYTES) throw MediaTooLarge()
                        out.write(buffer, 0, count)
                    }
                    out.toByteArray()
                }
            }
            return CallRecording.Hosted(bytes, contentType.ifEmpty { "audio/mpeg" })
        } finally {
            connection.disconnect()
        }
    }

    private fun queryString(vararg parameters: Pair<String, String?>): String {
        val pairs = parameters.filter { !it.second.isNullOrEmpty() }
        return if (pairs.isEmpty()) "" else pairs.joinToString("&", prefix = "?") { "${it.first}=${Uri.encode(it.second)}" }
    }

    private fun secureConnection(address: String): HttpsURLConnection {
        val url = URL(address)
        require(url.protocol == "https" && url.userInfo == null && url.host.isNotBlank()) { "HTTPS is required" }
        return (url.openConnection() as HttpsURLConnection).apply {
            instanceFollowRedirects = false
            connectTimeout = 15_000
            readTimeout = 20_000
        }
    }

    private fun get(path: String, token: String): JSONObject {
        val connection = secureConnection((server() ?: throw ServerNotSet()) + path)
        try {
            connection.requestMethod = "GET"
            connection.setRequestProperty("Accept", "application/json")
            connection.setRequestProperty("Authorization", "Bearer $token")
            val status = connection.responseCode
            if (status !in 200..299) throw failure(status, connection)
            return connection.inputStream.bufferedReader().use { reader -> reader.readText().ifBlank { "{}" }.let(::JSONObject) }
        } finally {
            connection.disconnect()
        }
    }

    private fun failure(status: Int, connection: HttpsURLConnection): ApiFailure = ApiFailure(status, parseApiErrorCode(readErrorBody(connection)))

    /** Reads at most 4 KiB of the error body; the body itself is never kept or logged. */
    private fun readErrorBody(connection: HttpsURLConnection): String? = try {
        connection.errorStream?.bufferedReader()?.use { reader ->
            val buffer = CharArray(4096)
            val count = reader.read(buffer)
            if (count > 0) String(buffer, 0, count) else null
        }
    } catch (_: Exception) {
        null
    }
}

// ---- Repository ------------------------------------------------------------------------------------------------------

internal fun aiCallsFailureMessage(error: Exception): String = when {
    error is ApiFailure && error.status == 404 -> "AI calls are not available on this server yet."
    else -> customersFailureMessage(error)
}

internal data class AiCallDetailState(val call: AiCallDetail? = null, val loading: Boolean = false, val error: String? = null)

/**
 * The signed-in employee's own AI voice calls (a manager's team, when chosen), held in memory only. Dropped when a
 * different employee signs in; narrowed the same way as [AnalyticsRepository]'s call log.
 */
internal class AiCallsRepository(
    private val enrollments: EnrollmentRepository,
    private val profile: () -> EmployeeProfile? = { null },
) {
    private val api = VoiceApi(enrollments::serverUrl)

    @Volatile private var ownerId: String? = null
    @Volatile private var seenSignature: String? = null

    private val mutableScope = MutableStateFlow<ScopeFilter>(ScopeFilter.All)
    /** A manager's filter of the list; [ScopeFilter.All] for anyone else. */
    val scope: StateFlow<ScopeFilter> = mutableScope.asStateFlow()

    private val mutableDetail = MutableStateFlow(AiCallDetailState())
    val detail: StateFlow<AiCallDetailState> = mutableDetail.asStateFlow()

    val calls = PagedList<AiCallItem>({ it.id }) { _, cursor ->
        val employee = scopeParam(mutableScope.value, profile())
        enrollments.authorized { api.calls(it, employee, cursor) }
    }

    private fun resetIfOwnerChanged() {
        val current = enrollments.status.value.employeeId.ifEmpty { null }
        if (ownerId != current) {
            if (ownerId != null) {
                mutableScope.value = ScopeFilter.All
                mutableDetail.value = AiCallDetailState()
                seenSignature = null
                calls.clear()
            }
            ownerId = current
        }
    }

    private fun syncScope() {
        val current = profile()
        val signature = scopeSignature(current)
        if (signature == seenSignature) return
        val previous = seenSignature
        seenSignature = signature
        mutableScope.value = normalizeFilter(mutableScope.value, current)
        if (previous != null && previous != "employee") calls.clear()
    }

    /** Loads on first use; a changed role or team is noticed and reloads the list. */
    suspend fun open() {
        resetIfOwnerChanged()
        syncScope()
        calls.ensureLoaded()
    }

    suspend fun setScope(filter: ScopeFilter) {
        resetIfOwnerChanged()
        syncScope()
        val next = normalizeFilter(filter, profile())
        if (mutableScope.value == next) return
        mutableScope.value = next
        calls.refresh()
    }

    suspend fun openDetail(callId: String) {
        mutableDetail.value = AiCallDetailState(loading = true)
        try {
            val loaded = enrollments.authorized { api.callDetail(it, callId) }
            mutableDetail.value = AiCallDetailState(call = loaded)
        } catch (error: Exception) {
            if (error is CancellationException) throw error
            mutableDetail.value = AiCallDetailState(error = aiCallsFailureMessage(error))
        }
    }

    fun closeDetail() {
        mutableDetail.value = AiCallDetailState()
    }

    suspend fun fetchRecording(callId: String): CallRecording = enrollments.authorized { api.recording(it, callId) }
}

// ---- UI --------------------------------------------------------------------------------------------------------------

private fun aiCallTimeFormat(): DateTimeFormatter = DateTimeFormatter.ofPattern("d MMM, h:mm a", Locale.getDefault()).withZone(ANALYTICS_ZONE)

/** The signed-in employee's own AI calls (a manager's team, when chosen): customer, agent, outcome and timestamp, with transcript and recording on tap. */
@Composable
internal fun AiCallsTab(repository: AiCallsRepository, scope: CoroutineScope, profile: EmployeeProfile? = null) {
    val state by repository.calls.state.collectAsStateWithLifecycle()
    val scopeFilter by repository.scope.collectAsStateWithLifecycle()
    val detail by repository.detail.collectAsStateWithLifecycle()
    val manager = profile.asManager()
    val context = LocalContext.current
    val uiScope = rememberCoroutineScope()
    var openCallId by rememberSaveable { mutableStateOf<String?>(null) }
    var recordingError by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(scopeSignature(profile)) { scope.launch { repository.open() } }

    Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        ScopeFilterBar(manager, scopeFilter, { next -> scope.launch { repository.setScope(next) } })
        when {
            state.items.isEmpty() && state.error != null -> AiCallsMessage {
                Text(state.error.orEmpty(), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.error)
                OutlinedButton(onClick = { scope.launch { repository.calls.refresh() } }, Modifier.heightIn(min = 48.dp)) { Text("Try again") }
            }
            state.items.isEmpty() && !state.loaded -> AiCallsMessage { CircularProgressIndicator() }
            state.items.isEmpty() -> AiCallsMessage {
                Text(if (scopeFilter != ScopeFilter.All) "No AI calls match." else "No AI calls yet.", style = MaterialTheme.typography.titleMedium)
                SupportingText("Calls your AI agents placed or received appear here.")
            }
            else -> LazyColumn(
                Modifier.fillMaxSize(),
                contentPadding = PaddingValues(start = 16.dp, end = 16.dp, bottom = 16.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (state.refreshing) item("progress") { LinearProgressIndicator(Modifier.fillMaxWidth()) }
                items(state.items, key = { it.id }) { call ->
                    AiCallRow(call) {
                        openCallId = call.id
                        recordingError = null
                        scope.launch { repository.openDetail(call.id) }
                    }
                }
                state.error?.let { message ->
                    item("error") {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(message, Modifier.weight(1f), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
                            TextButton(onClick = { scope.launch { repository.calls.loadMore() } }) { Text("Try again") }
                        }
                    }
                }
                if (state.nextCursor != null && state.error == null) {
                    item("more") {
                        // Composed only when the list is scrolled to its end, which is what asks for the next page.
                        LaunchedEffect(state.nextCursor) { scope.launch { repository.calls.loadMore() } }
                        Row(Modifier.fillMaxWidth().padding(8.dp), horizontalArrangement = Arrangement.Center) {
                            CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 2.dp)
                        }
                    }
                }
            }
        }
    }

    val openId = openCallId
    if (openId != null) {
        AiCallDetailDialog(
            detail = detail,
            recordingError = recordingError,
            onDismiss = {
                openCallId = null
                recordingError = null
                repository.closeDetail()
            },
            onPlayRecording = {
                recordingError = null
                uiScope.launch {
                    try {
                        val recording = repository.fetchRecording(openId)
                        playRecording(context, openId, recording)
                    } catch (error: Exception) {
                        if (error is CancellationException) throw error
                        recordingError = mediaFailureMessage(error)
                    }
                }
            },
        )
    }
}

@Composable
private fun AiCallsMessage(content: @Composable () -> Unit) {
    Column(
        Modifier.fillMaxWidth().padding(vertical = 40.dp, horizontal = 24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) { content() }
}

@Composable
private fun AiCallRow(item: AiCallItem, onClick: () -> Unit) {
    val problem = item.status == "failed" || item.status == "no_answer" || item.status == "busy"
    val tint = if (problem) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary
    val time = aiCallTimeFormat().format(Instant.ofEpochMilli(item.requestedAt))
    val duration = item.durationSeconds?.takeIf { it > 0 }?.let { formatDuration(it.toLong()) } ?: "Not connected"
    val outcomeText = item.outcome?.takeIf { it.isNotBlank() } ?: aiCallStatusLabel(item.status)
    val detail = buildList {
        add(item.agentName)
        add(outcomeText)
        if (item.hasRecording) add("Recording")
    }.joinToString(" · ")
    Surface(
        onClick = onClick,
        modifier = Modifier.fillMaxWidth().semantics(mergeDescendants = true) {},
        shape = MaterialTheme.shapes.medium,
        color = MaterialTheme.colorScheme.surface,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Row(
            Modifier.fillMaxWidth().heightIn(min = 64.dp).padding(horizontal = 14.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Surface(shape = CircleShape, color = tint.copy(alpha = 0.12f), modifier = Modifier.size(36.dp)) {
                Icon(painterResource(R.drawable.ic_call_other), contentDescription = null, tint = tint, modifier = Modifier.padding(8.dp))
            }
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(item.title(), style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(detail, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            Column(horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(time, style = MaterialTheme.typography.labelMedium)
                Text(duration, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}

@Composable
private fun AiCallDetailDialog(detail: AiCallDetailState, recordingError: String?, onDismiss: () -> Unit, onPlayRecording: () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(detail.call?.item?.title() ?: "AI call") },
        text = {
            Column(
                Modifier.heightIn(max = 420.dp).verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                when {
                    detail.loading -> CircularProgressIndicator()
                    detail.error != null -> Text(detail.error, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.error)
                    detail.call != null -> {
                        val call = detail.call.item
                        SupportingText(aiCallTimeFormat().format(Instant.ofEpochMilli(call.requestedAt)))
                        SupportingText(buildList {
                            add(call.agentName)
                            add(aiCallStatusLabel(call.status))
                            call.outcome?.takeIf { it.isNotBlank() }?.let(::add)
                        }.joinToString(" · "))
                        detail.call.summary?.takeIf { it.isNotBlank() }?.let {
                            Text("Summary", style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.SemiBold)
                            Text(it, style = MaterialTheme.typography.bodyMedium)
                        }
                        if (call.hasRecording) {
                            OutlinedButton(onClick = onPlayRecording, modifier = Modifier.heightIn(min = 48.dp)) { Text("Play recording") }
                            recordingError?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error) }
                        }
                        val transcript = detail.call.transcript?.takeIf { it.isNotBlank() }
                        Text("Transcript", style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.SemiBold)
                        if (transcript != null) Text(transcript, style = MaterialTheme.typography.bodyMedium)
                        else SupportingText("No transcript is kept for this call.")
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = onDismiss) { Text("Close") } },
    )
}

/** Opens the recording in whatever app the phone offers for its type: our own copy by a temporary content Uri, a vendor link directly. */
private suspend fun playRecording(context: Context, callId: String, recording: CallRecording) {
    val intent = when (recording) {
        is CallRecording.External -> Intent(Intent.ACTION_VIEW, Uri.parse(recording.url))
        is CallRecording.Hosted -> withContext(Dispatchers.IO) {
            clearSharedFiles(context)
            val uri = writeShareFile(context, recording.bytes, "ai-call-$callId")
            Intent(Intent.ACTION_VIEW).setDataAndType(uri, recording.mimeType).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
    }
    try {
        context.startActivity(intent)
    } catch (_: ActivityNotFoundException) {
        Toast.makeText(context, "No app can play this recording.", Toast.LENGTH_LONG).show()
    }
}
