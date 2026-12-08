package com.microorganics.calltracker

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class NotificationsScreenTest {
    private fun notification(json: String) = parseNotification(JSONObject(json))

    @Test fun notificationIsMappedFromACompleteWireObject() {
        val item = notification(
            """{
                "id":"notif_1","type":"assigned","customerId":"cus_1","customerName":"Asha Test",
                "title":"New customer","body":"Asha Test was assigned to you","createdAt":"2026-11-02T10:00:00Z","read":true
            }""",
        )
        assertEquals(
            NotificationItem(
                id = "notif_1", type = "assigned", customerId = "cus_1", customerName = "Asha Test",
                title = "New customer", body = "Asha Test was assigned to you", createdAt = 1793613600000L, read = true,
            ),
            item,
        )
    }

    @Test fun missingIdOrCreatedAtOrTypeRejectsTheNotification() {
        assertNull(notification("""{"type":"assigned","createdAt":"2026-11-02T10:00:00Z"}"""))
        assertNull(notification("""{"id":"notif_1","createdAt":"2026-11-02T10:00:00Z"}"""))
        assertNull(notification("""{"id":"notif_1","type":"assigned"}"""))
    }

    @Test fun missingTitleBodyAndReadFallBackToDefaults() {
        val item = notification("""{"id":"notif_1","type":"message","createdAt":"2026-11-02T10:00:00Z"}""")!!
        assertEquals("", item.title)
        assertEquals("", item.body)
        assertEquals(false, item.read)
        assertEquals(null, item.customerId)
        assertEquals(null, item.customerName)
    }
}
