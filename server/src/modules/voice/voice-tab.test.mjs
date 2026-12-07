import assert from "node:assert/strict";
import test from "node:test";

import { Miniflare } from "miniflare";

import { createDatabase, enableFeatures, loadModule } from "../../data/test-support.mjs";

const { createApp } = await loadModule("../app.ts");
const { retryPendingRecordings } = await loadModule("../voice/recording.ts");
const { clientJavaScript } = await loadModule("../admin-ui/client.ts");
const { adminHtml } = await loadModule("../admin-ui/page.ts");

const adminSecret = "synthetic-tab-admin-secret-not-for-deployment";
const tokenSecret = "synthetic-tab-token-secret-not-for-deployment";
const HOOK_URL = "https://voice.tuningresearch.com/api/webhooks/0123456789abcdef0123456789abcdef";
const SECRET_TRANSCRIPT = "Bot: SECRET-TRANSCRIPT-LINE hello\nCustomer: yes";

function stubNetwork(t) {
  const state = { calls: [], files: new Map() };
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const target = new URL(String(url));
    if (target.hostname === "files.example.test") {
      const file = state.files.get(target.pathname);
      if (!file) return new Response("gone", { status: 404 });
      return new Response(file.bytes, { status: file.status ?? 200, headers: { "Content-Type": file.type ?? "audio/mpeg" } });
    }
    state.calls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null });
    return new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
  };
  t.after(() => { globalThis.fetch = original; });
  return state;
}

async function fixture(t, { features = true } = {}) {
  const state = stubNetwork(t);
  const DB = await createDatabase(t);
  if (features) await enableFeatures(DB);
  const runtime = new Miniflare({
    workers: [{ config: {
      name: "voice-tab-tests", compatibilityDate: "2026-09-24",
      manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: "export default { fetch() { return new Response(null, { status: 404 }); } }" } } },
      env: { RECORDINGS: { type: "r2", name: "voice-tab-bucket" } },
    } }],
  });
  t.after(() => runtime.dispose());
  const RECORDINGS = await runtime.getR2Bucket("RECORDINGS");
  const env = { DB, RECORDINGS, TOKEN_HASH_SECRET: tokenSecret, LOCAL_ADMIN_SECRET: adminSecret, ENVIRONMENT: "development" };
  const app = createApp();
  const request = (path, init = {}) => app.request(new URL(path, "http://127.0.0.1"), init, env);
  const admin = (method, path, body) => request(path, {
    method, headers: { Authorization: `Bearer ${adminSecret}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const agent = async (extra = {}) => {
    const response = await admin("POST", "/v1/admin/voice/agents", { name: "Tab agent", provider: "tuning_voice", secrets: { webhookUrl: HOOK_URL }, ...extra });
    assert.equal(response.status, 201, await response.clone().text());
    const body = await response.json();
    return { id: body.agent.id, token: body.token };
  };
  const hook = (a, body) => request(`/v1/webhooks/voice/${a.id}`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${a.token}` }, body: JSON.stringify(body),
  });
  const customer = async (name, phone) => (await (await admin("POST", "/v1/admin/customers", { name, phone })).json()).customer;
  const list = async (query = "") => (await (await admin("GET", `/v1/admin/voice/calls${query}`)).json());
  const stats = async (query = "") => (await (await admin("GET", `/v1/admin/voice/calls/stats${query}`)).json());
  const events = async () => (await DB.prepare("SELECT * FROM activity_log WHERE category = 'voice' AND action IN ('transcript_viewed', 'recording_played') ORDER BY occurred_at, id").all()).results
    .map((row) => ({ ...row, details: JSON.parse(row.details) }));
  return { DB, RECORDINGS, env, request, admin, agent, hook, customer, list, stats, events, state };
}

const result = (id, extra = {}) => ({ call_id: id, call_type: "outbound", status: "completed", duration_seconds: 60, ...extra });

async function seeded(t) {
  const f = await fixture(t);
  const a = await f.agent({ options: { storeTranscripts: true } });
  const asha = await f.customer("Asha Example", "9876500001");
  const bina = await f.customer("Bina Example", "9876500002");
  const chitra = await f.customer("=cmd|' /C calc'!A0", "9876500003");
  const post = async (body) => assert.equal((await f.hook(a, body)).status, 200);
  await post(result("c_a", { phone: "+919876500001", disposition: "Interested", duration_seconds: 100, summary: "Wants the starter kit.", transcript: SECRET_TRANSCRIPT,
    recording_url: "https://files.example.test/a.mp3", sentiment: "Positive", qa_score: 90,
    extracted: { interested: true, business_name: "Sharma Medical", district: "Pune", state: "Maharashtra", business_type: "Retail", preferred_callback_time: "tomorrow", callback_requested: "yes" } }));
  await post(result("c_b", { phone: "+919876500002", status: "failed", duration_seconds: 0, disposition: "No Response", extracted: { interested: "no", business_name: "100% Pharma_ltd" } }));
  await post(result("c_c", { phone: "+919876500003", disposition: "Not Interested", duration_seconds: 20, summary: "=HYPERLINK(\"http://x\")", extracted: { interested: false, callback_requested: true } }));
  await post(result("c_d", { phone: "+919123456780", call_type: "inbound", disposition: "Query Resolved", duration_seconds: 40, extracted: { interested: "yes" } }));
  return { ...f, a, asha, bina, chitra };
}

test("filters: customer name, phone, business name (literal), outcome, interest, media flags, status, direction", async (t) => {
  const f = await seeded(t);
  const ids = async (query) => (await f.list(query)).items.map((item) => item.externalCallId).sort();
  assert.deepEqual(await ids(""), ["c_a", "c_b", "c_c", "c_d"]);
  assert.deepEqual(await ids("?q=asha"), ["c_a"]);
  assert.deepEqual(await ids("?q=98765000"), ["c_a", "c_b", "c_c"]);
  assert.deepEqual(await ids("?q=sharma%20med"), ["c_a"]);
  assert.deepEqual(await ids("?q=%25"), ["c_b"], "a percent sign is searched literally (only the business name 100% Pharma has one)");
  assert.deepEqual(await ids("?q=_"), ["c_b"], "an underscore is searched literally");
  assert.deepEqual(await ids("?outcome=Not%20Interested"), ["c_c"]);
  assert.deepEqual(await ids("?interested=true"), ["c_a", "c_d"]);
  assert.deepEqual(await ids("?interested=false"), ["c_a", "c_b", "c_c", "c_d"], "false means no restriction");
  assert.deepEqual(await ids("?hasRecording=true"), ["c_a"]);
  assert.deepEqual(await ids("?hasTranscript=true"), ["c_a"]);
  assert.deepEqual(await ids("?status=failed"), ["c_b"]);
  assert.deepEqual(await ids("?direction=received"), ["c_d"]);
  assert.deepEqual(await ids("?interested=true&direction=placed"), ["c_a"]);
  assert.deepEqual(await ids(`?agentId=${f.a.id}&customerId=${f.bina.id}`), ["c_b"]);
  const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
  assert.deepEqual(await ids(`?from=${today}&to=${today}`), ["c_a", "c_b", "c_c", "c_d"]);
  assert.deepEqual(await ids("?from=2020-01-01&to=2020-01-02"), []);
  // The interest chip follows the call's own answer.
  const byId = Object.fromEntries((await f.list()).items.map((item) => [item.externalCallId, item]));
  assert.deepEqual([byId.c_a.interested, byId.c_b.interested, byId.c_c.interested, byId.c_d.interested], [true, false, false, true]);
  assert.deepEqual([byId.c_a.hasRecording, byId.c_b.hasRecording, byId.c_a.hasTranscript, byId.c_b.hasTranscript], [true, false, true, false]);
  assert.equal(byId.c_a.sentiment, "positive");
  // Bad input is refused.
  for (const bad of ["?status=x", "?interested=maybe", "?from=2026-02-31", "?q=" + "x".repeat(101), "?unknown=1", "?limit=51"]) {
    assert.equal((await f.admin("GET", `/v1/admin/voice/calls${bad}`)).status, 400, bad);
  }
});

test("the agent's own interest field drives the interested filter and chip", async (t) => {
  const f = await fixture(t);
  const a = await f.agent({ interestedFollowUp: { interestField: "wants_more" } });
  await f.customer("Custom", "9876500011");
  await f.hook(a, result("k1", { phone: "+919876500011", extracted: { wants_more: "haan", interested: false } }));
  await f.hook(a, result("k2", { phone: "+919876500012", extracted: { wants_more: "no", interested: true } }));
  assert.deepEqual((await f.list("?interested=true")).items.map((item) => item.externalCallId), ["k1"]);
  const items = Object.fromEntries((await f.list()).items.map((item) => [item.externalCallId, item.interested]));
  assert.deepEqual(items, { k1: true, k2: false });
});

test("pagination: newest first, page size capped at 50, cursor with filters", async (t) => {
  const f = await fixture(t);
  const a = await f.agent();
  for (let index = 0; index < 7; index++) await f.hook(a, result(`p${index}`, { phone: `+9198765001${index}0`, started_at: `2026-01-0${index + 1}T10:00:00Z` }));
  const first = await f.list("?limit=3");
  assert.deepEqual(first.items.map((item) => item.externalCallId), ["p6", "p5", "p4"]);
  const second = await f.list(`?limit=3&cursor=${first.nextCursor}`);
  assert.deepEqual(second.items.map((item) => item.externalCallId), ["p3", "p2", "p1"]);
  const third = await f.list(`?limit=3&cursor=${second.nextCursor}`);
  assert.deepEqual(third.items.map((item) => item.externalCallId), ["p0"]);
  assert.equal(third.nextCursor, null);
  assert.equal((await f.list("?limit=50")).items.length, 7);
  const filtered = await f.list("?limit=2&status=completed");
  assert.equal(filtered.items.length, 2);
  assert.ok(filtered.nextCursor);
});

test("stats: totals for the filtered range, default window of 30 days, outcome counts", async (t) => {
  const f = await seeded(t);
  const all = await f.stats();
  assert.equal(all.total, 4);
  assert.equal(all.connected, 3);
  assert.equal(all.avgDurationSeconds, 53, "average of the connected calls (100, 20, 40)");
  assert.equal(all.interested, 2);
  assert.equal(all.callbacks, 2, "callback_requested true or yes");
  assert.deepEqual(all.outcomes.map((entry) => entry.value).sort(), ["Interested", "No Response", "Not Interested", "Query Resolved"]);
  const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
  assert.equal(all.to, today);
  assert.ok(all.from < all.to);
  const filtered = await f.stats("?direction=placed&interested=true");
  assert.deepEqual([filtered.total, filtered.connected, filtered.interested], [1, 1, 1]);
  // Outcome counts ignore an outcome filter so the select can still show every choice.
  const withOutcome = await f.stats("?outcome=Interested");
  assert.equal(withOutcome.total, 1);
  assert.equal(withOutcome.outcomes.length, 4);
  // Calls older than the default window are not counted without dates, and are with them.
  await f.DB.prepare("UPDATE voice_calls SET requested_at = '2020-05-05T10:00:00.000Z' WHERE external_call_id = 'c_b'").run();
  assert.equal((await f.stats()).total, 3);
  assert.equal((await f.stats("?from=2020-05-05&to=2020-05-05")).total, 1);
  assert.equal((await f.stats("?from=2020-05-05&to=2020-05-05")).from, "2020-05-05");
  const empty = await f.stats("?from=2019-01-01&to=2019-01-02");
  assert.deepEqual([empty.total, empty.avgDurationSeconds, empty.interested], [0, null, 0]);
  assert.equal((await f.admin("GET", "/v1/admin/voice/calls/stats?cursor=x")).status, 400);
});

test("detail: what we sent, what we received, transcript only when stored", async (t) => {
  const f = await fixture(t);
  const withTranscripts = await f.agent({ options: { storeTranscripts: true } });
  const without = await f.agent({ name: "No transcripts" });
  const customer = await f.customer("Detail Person", "9876500021");
  const sent = await f.admin("POST", "/v1/admin/voice/calls", { agentId: withTranscripts.id, customerIds: [customer.id], language: "hi", note: "Ask about the starter kit" });
  assert.equal(sent.status, 200);
  const [row] = (await f.DB.prepare("SELECT * FROM voice_calls").all()).results;
  await f.hook(withTranscripts, result("d1", { linekeep_request_id: row.request_id, phone: "+919876500021", disposition: "Interested", sentiment: "Neutral", transcript: SECRET_TRANSCRIPT,
    recording_url: "https://files.example.test/d.mp3", started_at: "2026-12-01T10:00:00Z", extracted: { interested: true } }));
  const detail = (await (await f.admin("GET", `/v1/admin/voice/calls/${row.id}`)).json()).call;
  assert.equal(detail.transcript, SECRET_TRANSCRIPT);
  assert.equal(detail.hasTranscript, true);
  assert.equal(detail.externalCallId, "d1");
  assert.equal(detail.sentiment, "neutral");
  assert.equal(detail.hasRecording, true);
  assert.equal(detail.recordingExpiresAt, "2026-12-08T10:00:00.000Z", "Tuning links last 7 days");
  assert.equal(detail.recording.stored, false);
  assert.deepEqual(detail.request, {
    requestId: row.request_id, requestedAt: row.requested_at, requestedBy: "local", language: "hi", note: "Ask about the starter kit", dispatch: { status: "accepted", reason: null },
  });
  const text = JSON.stringify(detail);
  assert.ok(!text.includes("0123456789abcdef0123456789abcdef"), "no webhook token");
  assert.ok(!text.includes("voice.tuningresearch.com/api/webhooks"), "no webhook address");
  // A failed dispatch shows its fixed reason.
  const other = await f.customer("Failed Person", "9876500022");
  globalThis.fetch = async () => new Response("SECRET vendor text", { status: 404 });
  await f.admin("POST", "/v1/admin/voice/calls", { agentId: without.id, customerIds: [other.id] });
  const failedRow = await f.DB.prepare("SELECT id FROM voice_calls WHERE customer_id = ?").bind(other.id).first();
  const failed = (await (await f.admin("GET", `/v1/admin/voice/calls/${failedRow.id}`)).json()).call;
  assert.deepEqual(failed.request.dispatch, { status: "failed", reason: "vendor_url_invalid" });
  assert.equal(failed.transcript, null);
  assert.equal(failed.hasTranscript, false);
  // An agent that keeps no transcripts stores none, and a call the vendor reported has no request block.
  await f.hook(without, result("d2", { phone: "+919123456781", call_type: "inbound", transcript: SECRET_TRANSCRIPT }));
  const received = (await f.list("?direction=received")).items[0];
  const receivedDetail = (await (await f.admin("GET", `/v1/admin/voice/calls/${received.id}`)).json()).call;
  assert.equal(receivedDetail.transcript, null);
  assert.equal(receivedDetail.request, null);
  assert.equal((await f.admin("GET", "/v1/admin/voice/calls/vcl_00000000-0000-4000-8000-000000000000")).status, 404);
});

test("recording copy: stored, not ready then stored, too large, not audio, refused link, no link", async (t) => {
  const f = await fixture(t);
  const a = await f.agent();
  const bytes = new Uint8Array([9, 8, 7, 6, 5]);
  f.state.files.set("/ok.mp3", { bytes, type: "audio/mpeg" });
  f.state.files.set("/page.mp3", { bytes, type: "text/html" });
  f.state.files.set("/huge.mp3", { bytes: new Uint8Array(26 * 1024 * 1024), type: "audio/mpeg" });
  const post = async (id, url, extra = {}) => { await f.hook(a, result(id, { phone: "+919876500031", recording_url: url, ...extra })); return (await f.DB.prepare("SELECT id FROM voice_calls WHERE external_call_id = ?").bind(id).first()).id; };
  const copy = async (id) => (await (await f.admin("POST", `/v1/admin/voice/calls/${id}/recording/copy`)).json());
  const ok = await post("r_ok", "https://files.example.test/ok.mp3");
  assert.deepEqual([(await copy(ok)).outcome, (await copy(ok)).outcome], ["stored", "already_stored"]);
  const key = (await f.DB.prepare("SELECT recording_key FROM voice_calls WHERE id = ?").bind(ok).first()).recording_key;
  assert.deepEqual([...new Uint8Array(await (await f.RECORDINGS.get(key)).arrayBuffer())], [...bytes]);
  const detail = (await (await f.admin("GET", `/v1/admin/voice/calls/${ok}`)).json()).call;
  assert.equal(detail.recording.stored, true);
  assert.equal(detail.recordingExpiresAt, null);
  // A fresh vendor recording answers 404 for a while: "not ready", then it works.
  const later = await post("r_later", "https://files.example.test/later.mp3");
  const first = await copy(later);
  assert.deepEqual([first.outcome, first.stored], ["not_ready", false]);
  f.state.files.set("/later.mp3", { bytes, type: "audio/wav" });
  assert.equal((await copy(later)).outcome, "stored");
  assert.equal((await f.DB.prepare("SELECT recording_key FROM voice_calls WHERE id = ?").bind(later).first()).recording_key, `voice-recordings/${later}.wav`);
  assert.equal((await copy(await post("r_big", "https://files.example.test/huge.mp3"))).outcome, "too_large");
  assert.equal((await copy(await post("r_html", "https://files.example.test/page.mp3"))).outcome, "not_audio");
  assert.equal((await copy(await post("r_ip", "https://10.0.0.5/a.mp3"))).outcome, "link_refused");
  const none = await post("r_none", undefined);
  assert.equal((await copy(none)).outcome, "no_link");
  // A link that is not https never gets stored in the first place.
  const http = await post("r_http", "http://files.example.test/ok.mp3");
  assert.equal((await copy(http)).outcome, "no_link");
  assert.equal((await f.admin("POST", "/v1/admin/voice/calls/vcl_00000000-0000-4000-8000-000000000000/recording/copy")).status, 404);
  assert.equal((await f.request(`/v1/admin/voice/calls/${ok}/recording/copy`, { method: "POST" })).status, 401);
});

test("pending copies are retried by the half-hourly job for a week, only for agents that keep recordings", async (t) => {
  const f = await fixture(t);
  const keeping = await f.agent({ name: "Keeper", options: { storeRecordings: true } });
  const plain = await f.agent({ name: "Plain" });
  f.state.files.set("/ok.mp3", { bytes: new Uint8Array([1, 2, 3]), type: "audio/mpeg" });
  const row = (id) => f.DB.prepare("SELECT * FROM voice_calls WHERE external_call_id = ?").bind(id).first();
  // The vendor is not ready when the result arrives, so the copy made during delivery fails.
  await f.hook(keeping, result("j_new", { phone: "+919876500041", recording_url: "https://files.example.test/pending.mp3" }));
  await f.hook(keeping, result("j_old", { phone: "+919876500042", recording_url: "https://files.example.test/pending.mp3" }));
  await f.hook(plain, result("j_plain", { phone: "+919876500043", recording_url: "https://files.example.test/pending.mp3" }));
  await f.DB.prepare("UPDATE voice_calls SET requested_at = ? WHERE external_call_id = 'j_old'").bind(new Date(Date.now() - 8 * 86_400_000).toISOString()).run();
  assert.equal((await row("j_new")).recording_key, null);
  assert.deepEqual(await retryPendingRecordings(f.env), { tried: 1, stored: 0 }, "still 404");
  f.state.files.set("/pending.mp3", { bytes: new Uint8Array([4, 5, 6]), type: "audio/mpeg" });
  assert.deepEqual(await retryPendingRecordings(f.env), { tried: 1, stored: 1 });
  assert.ok((await row("j_new")).recording_key);
  assert.equal((await row("j_old")).recording_key, null, "older than seven days");
  assert.equal((await row("j_plain")).recording_key, null, "the agent does not keep recordings");
  assert.deepEqual(await retryPendingRecordings(f.env), { tried: 0, stored: 0 });
  // A redelivery of a result also retries a pending copy.
  await f.hook(keeping, result("j_again", { phone: "+919876500044", recording_url: "https://files.example.test/later2.mp3" }));
  assert.equal((await row("j_again")).recording_key, null);
  f.state.files.set("/later2.mp3", { bytes: new Uint8Array([7]), type: "audio/mpeg" });
  await f.hook(keeping, result("j_again", { phone: "+919876500044", recording_url: "https://files.example.test/later2.mp3" }));
  assert.ok((await row("j_again")).recording_key);
});

test("export: filtered CSV, no transcripts, spreadsheet formulas neutralised, admin only", async (t) => {
  const f = await seeded(t);
  const response = await f.admin("GET", "/v1/admin/voice/calls/export");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Content-Type"), /^text\/csv/);
  assert.match(response.headers.get("Content-Disposition"), /^attachment; filename="linekeep-ai-calls-\d{4}-\d{2}-\d{2}\.csv"$/);
  const text = await response.text();
  const lines = text.trim().split("\r\n");
  assert.equal(lines[0], "time_ist,direction,customer,phone,agent,status,duration_seconds,outcome,interested,district,state,business_type,callback_time,summary");
  assert.equal(lines.length, 5);
  assert.ok(!text.includes("SECRET-TRANSCRIPT"));
  assert.match(text, /Asha Example,'\+919876500001,Tab agent,completed,100,Interested,yes,Pune,Maharashtra,Retail,tomorrow,Wants the starter kit\./);
  // A name or summary that starts like a formula is prefixed so a spreadsheet shows it as text.
  assert.match(text, /placed,'=cmd\|' \/C calc'!A0,/);
  assert.match(text, /"'=HYPERLINK\(""http:\/\/x""\)"/);
  for (const line of lines.slice(1)) assert.ok(!/^[=+\-@]/.test(line.split(",")[2] ?? ""));
  const filtered = (await (await f.admin("GET", "/v1/admin/voice/calls/export?interested=true&direction=placed")).text()).trim().split("\r\n");
  assert.equal(filtered.length, 2);
  assert.equal((await f.request("/v1/admin/voice/calls/export")).status, 401);
  assert.equal((await f.admin("GET", "/v1/admin/voice/calls/export?limit=5")).status, 400);
});

test("opening a transcript or playing a recording is logged once per five minutes, without content or phone", async (t) => {
  const f = await seeded(t);
  const call = await f.DB.prepare("SELECT id FROM voice_calls WHERE external_call_id = 'c_a'").first();
  const other = await f.DB.prepare("SELECT id FROM voice_calls WHERE external_call_id = 'c_b'").first();
  await f.RECORDINGS.put("voice-recordings/test.mp3", new Uint8Array([1, 2, 3]), { httpMetadata: { contentType: "audio/mpeg" } });
  await f.DB.prepare("UPDATE voice_calls SET recording_key = 'voice-recordings/test.mp3' WHERE id = ?").bind(call.id).run();
  for (let index = 0; index < 3; index++) {
    assert.equal((await f.admin("GET", `/v1/admin/voice/calls/${call.id}`)).status, 200);
    assert.equal((await f.admin("GET", `/v1/admin/voice/calls/${call.id}/recording`)).status, 200);
  }
  // A call without a transcript or recording logs nothing.
  await f.admin("GET", `/v1/admin/voice/calls/${other.id}`);
  const events = await f.events();
  assert.deepEqual(events.map((event) => event.action), ["transcript_viewed", "recording_played"]);
  assert.deepEqual(events[0].details, { agent: "Tab agent", call: call.id });
  assert.equal(events[0].actor_type, "admin");
  const customer = await f.DB.prepare("SELECT id FROM customers WHERE name = 'Asha Example'").first();
  assert.equal(events[0].target_id, customer.id);
  const text = JSON.stringify(events);
  for (const secret of ["SECRET-TRANSCRIPT", "9876500001", "Wants the starter kit"]) assert.ok(!text.includes(secret), secret);
  // After five minutes it is logged again.
  await f.DB.prepare("UPDATE activity_log SET occurred_at = ? WHERE category = 'voice' AND action IN ('transcript_viewed', 'recording_played')")
    .bind(new Date(Date.now() - 6 * 60_000).toISOString()).run();
  await f.admin("GET", `/v1/admin/voice/calls/${call.id}`);
  assert.equal((await f.events()).filter((event) => event.action === "transcript_viewed").length, 2);
  // The vendor-link answer counts as playing, too.
  await f.DB.prepare("UPDATE voice_calls SET recording_key = NULL WHERE id = ?").bind(call.id).run();
  await f.admin("GET", `/v1/admin/voice/calls/${call.id}/recording`);
  assert.equal((await f.events()).filter((event) => event.action === "recording_played").length, 2);
});

test("the new endpoints need the administrator and the customers feature", async (t) => {
  const f = await fixture(t);
  for (const [method, path] of [["GET", "/v1/admin/voice/calls/stats"], ["GET", "/v1/admin/voice/calls/export"], ["GET", "/v1/admin/voice/calls"], ["POST", "/v1/admin/voice/calls/vcl_00000000-0000-4000-8000-000000000000/recording/copy"]]) {
    assert.equal((await f.request(path, { method, headers: { "Content-Type": "application/json" } })).status, 401, path);
  }
  const off = await fixture(t, { features: false });
  for (const path of ["/v1/admin/voice/calls/stats", "/v1/admin/voice/calls/export", "/v1/admin/voice/calls"]) {
    const response = await off.admin("GET", path);
    assert.equal(response.status, 404, path);
    assert.equal((await response.json()).error.code, "feature_disabled");
  }
});

test("the dashboard has an AI calls tab and the old Customers-tab panel is gone", async (t) => {
  const f = await fixture(t);
  assert.doesNotThrow(() => new Function(clientJavaScript), "the dashboard script parses");
  assert.match(adminHtml, /id="ai-calls-tab"[^>]*href="#ai-calls"/);
  assert.match(adminHtml, /id="ai-calls-panel"[^>]*role="tabpanel"/);
  assert.match(adminHtml, /id="aic-detail"/);
  for (const gone of ["customers-aicalls", "aicalls-view", "aicalls-form"]) {
    assert.ok(!adminHtml.includes(gone), gone);
    assert.ok(!clientJavaScript.includes(gone), gone);
  }
  assert.match(clientJavaScript, /'ai-calls'/);
  const page = await f.admin("GET", "/admin/");
  assert.ok([200, 308].includes(page.status));
});
