package com.microorganics.calltracker

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AiCallsScreenTest {
    private fun call(json: String) = parseAiCall(JSONObject(json))

    @Test fun aiCallIsMappedFromACompleteWireObject() {
        val item = call(
            """{
                "id":"call_1","agentName":"Maya","customer":{"id":"cus_1","name":"Asha Test"},
                "phone":"+919000000001","direction":"received","status":"completed","outcome":"Booked",
                "durationSeconds":95,"requestedAt":"2026-11-02T10:00:00Z","hasRecording":true
            }""",
        )
        assertEquals(
            AiCallItem(
                id = "call_1", agentName = "Maya", customerId = "cus_1", customerName = "Asha Test",
                phone = "+919000000001", direction = "received", status = "completed", outcome = "Booked",
                durationSeconds = 95, requestedAt = 1793613600000L, hasRecording = true,
            ),
            item,
        )
    }

    @Test fun missingIdOrRequestedAtRejectsTheCall() {
        assertNull(call("""{"requestedAt":"2026-11-02T10:00:00Z"}"""))
        assertNull(call("""{"id":"call_1"}"""))
    }

    @Test fun missingAgentNameAndDirectionFallBackToDefaults() {
        val item = call("""{"id":"call_1","requestedAt":"2026-11-02T10:00:00Z"}""")!!
        assertEquals("AI agent", item.agentName)
        assertEquals("placed", item.direction)
        assertEquals("other", item.status)
        assertEquals(false, item.hasRecording)
    }

    @Test fun recordingPresenceComesFromEitherTheFlagOrAnAttachedRecording() {
        assertTrue(call("""{"id":"c","requestedAt":"2026-11-02T10:00:00Z","hasRecording":true}""")!!.hasRecording)
        assertTrue(call("""{"id":"c","requestedAt":"2026-11-02T10:00:00Z","recording":{"id":"r"}}""")!!.hasRecording)
        assertEquals(false, call("""{"id":"c","requestedAt":"2026-11-02T10:00:00Z"}""")!!.hasRecording)
    }

    @Test fun detailAddsSummaryAndTranscriptToTheSameCall() {
        val detail = parseAiCallDetail(
            JSONObject("""{"id":"call_1","requestedAt":"2026-11-02T10:00:00Z","summary":"Booked a visit","transcript":"Hello"}"""),
        )!!
        assertEquals("call_1", detail.item.id)
        assertEquals("Booked a visit", detail.summary)
        assertEquals("Hello", detail.transcript)
    }

    @Test fun detailIsRejectedWhenTheUnderlyingCallIsMalformed() {
        assertNull(parseAiCallDetail(JSONObject("""{"summary":"x"}""")))
    }

    @Test fun titlePrefersCustomerNameThenPhoneThenUnknown() {
        val base = call("""{"id":"c","requestedAt":"2026-11-02T10:00:00Z","customer":{"name":"Asha"},"phone":"+91900000"}""")!!
        assertEquals("Asha", base.title())
        assertEquals("+91900000", base.copy(customerName = null).title())
        assertEquals("Unknown number", base.copy(customerName = null, phone = null).title())
    }

    @Test fun statusLabelsCoverEveryKnownStatusAndFallBackToOther() {
        assertEquals("Queued", aiCallStatusLabel("queued"))
        assertEquals("In progress", aiCallStatusLabel("in_progress"))
        assertEquals("Completed", aiCallStatusLabel("completed"))
        assertEquals("Failed", aiCallStatusLabel("failed"))
        assertEquals("No answer", aiCallStatusLabel("no_answer"))
        assertEquals("Busy", aiCallStatusLabel("busy"))
        assertEquals("Other", aiCallStatusLabel("something_new"))
    }

    @Test fun aNotFoundFailureNamesAiCallsSpecifically() {
        assertEquals("AI calls are not available on this server yet.", aiCallsFailureMessage(ApiFailure(404)))
    }

    @Test fun otherFailuresFallBackToTheSharedCustomersMessage() {
        assertEquals(customersFailureMessage(ApiFailure(500)), aiCallsFailureMessage(ApiFailure(500)))
    }
}
