package com.microorganics.calltracker

import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.io.IOException
import java.net.URL
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import javax.net.ssl.HttpsURLConnection

// ---- Wire shapes and parsing ----------------------------------------------------------------------------------------

/** One push/device feed entry, scoped strictly to the signed-in employee; never a manager's team. */
internal data class NotificationItem(
    val id: String,
    val type: String,
    val customerId: String?,
    val customerName: String?,
    val title: String,
    val body: String,
    val createdAt: Long,
    val read: Boolean,
)

internal fun parseNotification(json: JSONObject): NotificationItem? {
    val id = json.optionalString("id") ?: return null
    val createdAt = json.optionalTime("createdAt") ?: return null
    return NotificationItem(
        id = id,
        type = json.optionalString("type") ?: return null,
        customerId = json.optionalString("customerId"),
        customerName = json.optionalString("customerName"),
        title = json.optionalString("title").orEmpty(),
        body = json.optionalString("body").orEmpty(),
        createdAt = createdAt,
        read = json.optBoolean("read", false),
    )
}

// ---- Transport -------------------------------------------------------------------------------------------------------

/**
 * Read-only feed and read-state calls for the signed-in employee's own notifications. Called only from an IO
 * dispatcher. Same transport rules as [DeviceApi]: HTTPS only, no redirects, no logging.
 */
internal class NotificationsApi(private val server: () -> String?) {

    fun list(enrollment: Enrollment, cursor: String?, limit: Int = PAGE_SIZE): Page<NotificationItem> =
        parsePage(get("/v1/device/notifications" + queryString("cursor" to cursor, "limit" to limit.toString()), enrollment.token), ::parseNotification)

    fun unreadCount(enrollment: Enrollment): Int = get("/v1/device/notifications/unread-count", enrollment.token).optInt("count", 0)

    /** Idempotent; a 404 (unknown id, or someone else's) surfaces as [ApiFailure]. */
    fun markRead(enrollment: Enrollment, id: String) {
        post("/v1/device/notifications/${Uri.encode(id)}/read", enrollment.token)
    }

    fun markAllRead(enrollment: Enrollment): Int = post("/v1/device/notifications/read-all", enrollment.token).optInt("updated", 0)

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

    private fun get(path: String, token: String): JSONObject = request("GET", path, token)

    /** Bodiless POST: an explicit empty body so `Content-Length: 0` is always present. */
    private fun post(path: String, token: String): JSONObject = request("POST", path, token)

    private fun request(method: String, path: String, token: String): JSONObject {
        val connection = secureConnection((server() ?: throw ServerNotSet()) + path)
        try {
            connection.requestMethod = method
            connection.setRequestProperty("Accept", "application/json")
            connection.setRequestProperty("Authorization", "Bearer $token")
            if (method == "POST") {
                connection.doOutput = true
                connection.setFixedLengthStreamingMode(0)
                connection.outputStream.close()
            }
            val status = connection.responseCode
            if (status !in 200..299) throw ApiFailure(status, errorCode(connection))
            return connection.inputStream.bufferedReader().use { reader -> reader.readText().ifBlank { "{}" }.let(::JSONObject) }
        } finally {
            connection.disconnect()
        }
    }

    /** Reads at most 4 KiB of the error body for its code; the body itself is never kept or logged. */
    private fun errorCode(connection: HttpsURLConnection): String? = try {
        connection.errorStream?.bufferedReader()?.use { reader ->
            val buffer = CharArray(4096)
            val count = reader.read(buffer)
            parseApiErrorCode(if (count > 0) String(buffer, 0, count) else null)
        }
    } catch (_: Exception) {
        null
    }
}

// ---- Repository ------------------------------------------------------------------------------------------------------

/**
 * The signed-in employee's own notification feed and unread count, held in memory only. Strictly personal: never
 * narrowed or widened by manager scope. Dropped when a different employee signs in.
 */
internal class NotificationsRepository(private val enrollments: EnrollmentRepository) {
    private val api = NotificationsApi(enrollments::serverUrl)

    @Volatile private var ownerId: String? = null

    private val mutableUnread = MutableStateFlow(0)
    val unreadCount: StateFlow<Int> = mutableUnread.asStateFlow()

    val notifications = PagedList<NotificationItem>({ it.id }) { _, cursor -> enrollments.authorized { api.list(it, cursor) } }

    private fun resetIfOwnerChanged() {
        val current = enrollments.status.value.employeeId.ifEmpty { null }
        if (ownerId != current) {
            if (ownerId != null) {
                mutableUnread.value = 0
                notifications.clear()
            }
            ownerId = current
        }
    }

    /** Loads the list on first use; a changed employee is noticed and reloads. */
    suspend fun open() {
        resetIfOwnerChanged()
        notifications.ensureLoaded()
    }

    /** Refreshed on resume and after a sync; a failure leaves the last known count alone. */
    suspend fun refreshUnreadCount() {
        resetIfOwnerChanged()
        try {
            mutableUnread.value = enrollments.authorized { api.unreadCount(it) }
        } catch (error: Exception) {
            if (error is CancellationException) throw error
        }
    }

    suspend fun markRead(id: String) {
        try {
            enrollments.authorized { api.markRead(it, id) }
        } catch (error: Exception) {
            if (error is CancellationException) throw error
            return
        }
        notifications.update(id) { it.copy(read = true) }
        mutableUnread.update { (it - 1).coerceAtLeast(0) }
    }

    suspend fun markAllRead() {
        try {
            enrollments.authorized { api.markAllRead(it) }
        } catch (error: Exception) {
            if (error is CancellationException) throw error
            return
        }
        notifications.refresh()
        mutableUnread.value = 0
    }
}

// ---- UI --------------------------------------------------------------------------------------------------------------

private val notificationTimeFormat = DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM, FormatStyle.SHORT).withZone(ZoneId.systemDefault())

/** The bell shown in every main screen's header; its badge is the unread count, capped the same way as chats. */
@Composable
internal fun NotificationBell(unreadCount: Int, onClick: () -> Unit, modifier: Modifier = Modifier) {
    Box(modifier) {
        ShellIconButton(R.drawable.ic_notifications, if (unreadCount > 0) "$unreadCount unread notifications" else "Notifications", onClick)
        if (unreadCount > 0) {
            UnreadBadge(unreadCount, "$unreadCount unread notifications", Modifier.align(Alignment.TopEnd).offset(x = (-2).dp, y = 2.dp))
        }
    }
}

/** Full-screen list behind the bell: newest first, infinite-scroll, with a "mark all read" action. Tapping an item marks it read and opens it. */
@Composable
internal fun NotificationCenterScreen(
    repository: NotificationsRepository,
    scope: CoroutineScope,
    onOpen: (NotificationItem) -> Unit,
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val state by repository.notifications.state.collectAsStateWithLifecycle()
    BackHandler(onBack = onClose)
    LaunchedEffect(Unit) { scope.launch { repository.open() } }

    Column(modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 2.dp), verticalAlignment = Alignment.CenterVertically) {
            IconAction(R.drawable.ic_back, "Back", onClose)
            Text("Notifications", Modifier.weight(1f).padding(start = 8.dp), style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
            if (state.items.any { !it.read }) {
                IconAction(R.drawable.ic_chat_done_all, "Mark all read", { scope.launch { repository.markAllRead() } })
            }
        }
        when {
            state.items.isEmpty() && state.error != null -> NotificationsMessage {
                Text(state.error.orEmpty(), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.error)
                OutlinedButton(onClick = { scope.launch { repository.notifications.refresh() } }, Modifier.heightIn(min = 48.dp)) { Text("Try again") }
            }
            state.items.isEmpty() && !state.loaded -> NotificationsMessage { CircularProgressIndicator() }
            state.items.isEmpty() -> NotificationsMessage {
                Text("No notifications yet.", style = MaterialTheme.typography.titleMedium)
                SupportingText("New assignments, messages and follow-ups appear here.")
            }
            else -> LazyColumn(
                Modifier.fillMaxSize(),
                contentPadding = PaddingValues(start = 16.dp, end = 16.dp, bottom = 16.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (state.refreshing) item("progress") { LinearProgressIndicator(Modifier.fillMaxWidth()) }
                items(state.items, key = { it.id }) { notification ->
                    NotificationRow(notification) {
                        scope.launch { repository.markRead(notification.id) }
                        onOpen(notification)
                    }
                }
                state.error?.let { message ->
                    item("error") {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(message, Modifier.weight(1f), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
                            TextButton(onClick = { scope.launch { repository.notifications.loadMore() } }) { Text("Try again") }
                        }
                    }
                }
                if (state.nextCursor != null && state.error == null) {
                    item("more") {
                        // Composed only when the list is scrolled to its end, which is what asks for the next page.
                        LaunchedEffect(state.nextCursor) { scope.launch { repository.notifications.loadMore() } }
                        Row(Modifier.fillMaxWidth().padding(8.dp), horizontalArrangement = Arrangement.Center) {
                            CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 2.dp)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun NotificationsMessage(content: @Composable () -> Unit) {
    Column(
        Modifier.fillMaxWidth().padding(vertical = 40.dp, horizontal = 24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) { content() }
}

@Composable
private fun NotificationRow(item: NotificationItem, onClick: () -> Unit) {
    val time = formatTime(notificationTimeFormat, item.createdAt).orEmpty()
    Surface(
        onClick = onClick,
        modifier = Modifier.fillMaxWidth().semantics(mergeDescendants = true) {},
        shape = MaterialTheme.shapes.medium,
        color = if (item.read) MaterialTheme.colorScheme.surface else MaterialTheme.colorScheme.primaryContainer,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    item.title, Modifier.weight(1f), style = MaterialTheme.typography.titleSmall,
                    fontWeight = if (item.read) FontWeight.Normal else FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis,
                )
                Text(time, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            Text(item.body, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
    }
}
