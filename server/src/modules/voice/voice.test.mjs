import assert from "node:assert/strict";
import test from "node:test";

import { Miniflare } from "miniflare";

import { createDatabase, enableFeatures, loadModule } from "../../data/test-support.mjs";

const { createApp } = await loadModule("../app.ts");
const { createIdentityRepository } = await loadModule("./identity.ts");
const { checkVendorUrl } = await loadModule("../voice/url-guard.ts");
const { listProviders, getProvider } = await loadModule("../voice/providers/index.ts");
const { parseBodyTemplate, renderTemplate } = await loadModule("../voice/template.ts");
const { readPath, isValidPath } = await loadModule("../voice/text.ts");

const adminSecret = "synthetic-voice-admin-secret-not-for-deployment";
const tokenSecret = "synthetic-voice-token-secret-not-for-deployment";
const HOOK_TOKEN = "synthetic-voice-hook-token-for-tests";
const HOOK_URL = `https://voice.tuningresearch.com/api/webhooks/${HOOK_TOKEN}`;
const GENERIC_URL = "https://agent.example.test/hooks/SECRETPATH0123456789";
const PHONE = "9876500001";
const PHONE_E164 = "+919876500001";
const FAKE_SUMMARY = "SECRET-SUMMARY-private-call-content";

/** Plays the vendor: records every request the Worker makes to a vendor and answers from `state.answer`. */
function stubNetwork(t) {
  const state = { calls: [], answer: () => new Response(JSON.stringify({ accepted: 1, duplicate: 0, mode: "live", runs: ["run_1"] }), { status: 202 }), recordings: new Map() };
  const logs = [];
  const original = globalThis.fetch;
  const log = console.log;
  globalThis.fetch = async (url, init = {}) => {
    const target = new URL(String(url));
    if (target.hostname === "files.example.test") {
      const file = state.recordings.get(target.pathname);
      if (!file) return new Response("gone", { status: 404 });
      if (file.redirect) return new Response(null, { status: 302, headers: { Location: file.redirect } });
      return new Response(file.bytes, { status: 200, headers: { "Content-Type": file.type ?? "audio/mpeg" } });
    }
    state.calls.push({ url: String(url), method: init.method, headers: { ...init.headers }, body: init.body ? JSON.parse(init.body) : null, redirect: init.redirect });
    return state.answer(state.calls.at(-1));
  };
  console.log = (...args) => { logs.push(args.map(String).join(" ")); };
  t.after(() => { globalThis.fetch = original; console.log = log; });
  return { state, logs };
}

async function fixture(t, { features = true } = {}) {
  const network = stubNetwork(t);
  const DB = await createDatabase(t);
  if (features) await enableFeatures(DB);
  const runtime = new Miniflare({
    workers: [{ config: {
      name: "voice-tests", compatibilityDate: "2026-09-24",
      manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: "export default { fetch() { return new Response(null, { status: 404 }); } }" } } },
      env: { RECORDINGS: { type: "r2", name: "voice-test-bucket" } },
    } }],
  });
  t.after(() => runtime.dispose());
  const RECORDINGS = await runtime.getR2Bucket("RECORDINGS");
  const env = { DB, RECORDINGS, TOKEN_HASH_SECRET: tokenSecret, LOCAL_ADMIN_SECRET: adminSecret, ENVIRONMENT: "development" };
  const app = createApp();
  const request = (path, init = {}, overrides = {}) => app.request(new URL(path, "http://127.0.0.1"), init, { ...env, ...overrides });
  const admin = (method, path, body, overrides) => request(path, {
    method, headers: { Authorization: `Bearer ${adminSecret}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }, overrides);
  const hook = (agentId, body, { token, header = "bearer", raw } = {}) => request(`/v1/webhooks/voice/${agentId}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token === undefined ? {} : header === "bearer" ? { Authorization: `Bearer ${token}` } : { "X-Linekeep-Token": token }) },
    body: raw ?? JSON.stringify(body),
  });
  const customer = async (name, phone) => (await (await admin("POST", "/v1/admin/customers", { name, phone })).json()).customer;
  const tuning = async (extra = {}) => {
    const response = await admin("POST", "/v1/admin/voice/agents", {
      name: "Sales caller", provider: "tuning_voice", secrets: { webhookUrl: HOOK_URL }, config: { extractFields: "interested, budget" }, ...extra,
    });
    assert.equal(response.status, 201, await response.clone().text());
    return response.json();
  };
  const generic = async (extra = {}) => {
    const response = await admin("POST", "/v1/admin/voice/agents", {
      name: "Generic caller", provider: "generic_webhook",
      secrets: { url: GENERIC_URL, headers: "Authorization: Bearer GENERIC-SECRET-HEADER-VALUE\nX-Team: sales" },
      config: {
        bodyTemplate: '{"contact":{"name":"{{customer.name}}","phone":"{{customer.phone}}"},"ref":"{{request.id}}","note":"{{note}}","handler":"{{handler.name}}","cid":"{{customer.id}}"}',
        mapExternalCallId: "data.id", mapRequestId: "data.ref", mapStatus: "data.state", mapPhone: "data.number", mapDuration: "data.seconds",
        mapSummary: "data.notes", mapDisposition: "data.result", mapQaScore: "data.qa", mapRecordingUrl: "data.audio", mapTranscript: "data.text", mapExtracted: "data.answers",
      },
      ...extra,
    });
    assert.equal(response.status, 201, await response.clone().text());
    return response.json();
  };
  const calls = async (where = "1 = 1", ...bindings) => (await DB.prepare(`SELECT * FROM voice_calls WHERE ${where} ORDER BY requested_at, id`).bind(...bindings).all()).results;
  const activity = async () => (await DB.prepare("SELECT * FROM activity_log WHERE category = 'voice' ORDER BY occurred_at, id").all()).results
    .map((row) => ({ ...row, details: JSON.parse(row.details) }));
  const tuningResult = (requestId, extra = {}) => ({
    call_id: "call_001", call_type: "outbound", status: "completed", phone: PHONE_E164, name: "Asha", started_at: "2026-12-05T10:00:00Z",
    duration_seconds: 95, recording_url: "https://files.example.test/rec1.mp3", transcript: "Bot: hello\nCustomer: hi", summary: FAKE_SUMMARY,
    disposition: "Interested", sentiment: "positive", qa_score: 88, linekeep_request_id: requestId, extracted: { interested: true, budget: 250000 }, ...extra,
  });
  return { DB, RECORDINGS, env, request, admin, hook, customer, tuning, generic, calls, activity, tuningResult, ...network };
}

test("provider registry exposes schemas the dashboard renders from", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(listProviders().map((provider) => provider.id), ["tuning_voice", "generic_webhook"]);
  assert.equal(getProvider("nope"), undefined);
  const response = await f.admin("GET", "/v1/admin/voice/providers");
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.encryptionReady, true);
  const tuning = body.providers.find((provider) => provider.id === "tuning_voice");
  assert.equal(tuning.supportsTest, true);
  assert.ok(tuning.setupSteps.length >= 4);
  const url = tuning.fields.find((field) => field.key === "webhookUrl");
  assert.equal(url.secret, true);
  assert.equal(url.required, true);
  const generic = body.providers.find((provider) => provider.id === "generic_webhook");
  assert.ok(generic.fields.some((field) => field.group === "Result mapping"));
  assert.ok(generic.fields.find((field) => field.key === "headers").secret);
});

test("admin endpoints need the administrator and the customers feature", async (t) => {
  const f = await fixture(t);
  for (const [method, path] of [["GET", "/v1/admin/voice/agents"], ["GET", "/v1/admin/voice/providers"], ["GET", "/v1/admin/voice/calls"], ["POST", "/v1/admin/voice/calls"]]) {
    const response = await f.request(path, { method, headers: { "Content-Type": "application/json" }, ...(method === "POST" ? { body: "{}" } : {}) });
    assert.equal(response.status, 401, path);
  }
  const off = await fixture(t, { features: false });
  for (const [method, path] of [["GET", "/v1/admin/voice/agents"], ["GET", "/v1/admin/voice/calls"], ["GET", "/v1/admin/customers/cus_x/voice-calls"]]) {
    const response = await off.admin(method, path);
    assert.equal(response.status, 404, path);
    assert.equal((await response.json()).error.code, "feature_disabled");
  }
});

test("creating an agent returns the token once; no GET ever returns a secret", async (t) => {
  const f = await fixture(t);
  const created = await f.tuning();
  assert.match(created.token, /^lkv_[0-9a-f]{64}$/);
  const agent = created.agent;
  assert.equal(agent.provider, "tuning_voice");
  assert.deepEqual(agent.config, { extractFields: "interested, budget" });
  assert.equal(agent.secrets.webhookUrl.set, true);
  assert.match(agent.secrets.webhookUrl.hint, /^htt••••/);
  assert.equal(agent.resultUrl, `http://127.0.0.1/v1/webhooks/voice/${agent.id}`);
  assert.equal(agent.problems.length, 0);
  const guide = Object.fromEntries(agent.setup.map((block) => [block.id, block.value]));
  assert.equal(guide.header, `Authorization: Bearer ${created.token}`);
  assert.match(guide.body, /\{\{extract\.interested\}\}/);
  assert.match(guide.body, /\{\{row\.linekeep_request_id\}\}/);
  assert.equal(JSON.parse(guide.lead).linekeep_request_id.startsWith("vrq_"), true);
  // Stored: encrypted secrets, hashed token. Neither plaintext appears in the row.
  const row = await f.DB.prepare("SELECT * FROM voice_agents WHERE id = ?").bind(agent.id).first();
  assert.ok(!JSON.stringify(row).includes(HOOK_TOKEN));
  assert.ok(!JSON.stringify(row).includes(created.token));
  assert.ok(row.secrets.startsWith("v1."));
  assert.equal(row.token_hash.length, 64);
  // Every read hides secrets and the token.
  for (const response of [await f.admin("GET", "/v1/admin/voice/agents"), await f.admin("PATCH", `/v1/admin/voice/agents/${agent.id}`, { name: "Renamed" })]) {
    const text = await response.text();
    assert.ok(!text.includes(HOOK_TOKEN), "webhook token leaked");
    assert.ok(!text.includes(created.token), "bearer token leaked");
    assert.match(text, /Authorization: Bearer <your Linekeep token>/);
  }
  const listed = (await (await f.admin("GET", "/v1/admin/voice/agents")).json()).items;
  assert.equal(listed.length, 1);
  assert.equal(listed[0].name, "Renamed");
});

test("a secret survives a PATCH that omits it, can be replaced, and can be cleared", async (t) => {
  const f = await fixture(t);
  const { agent } = await f.tuning();
  const other = "https://voice.tuningresearch.com/api/webhooks/ffffffffffffffffffffffffffffffff";
  assert.equal((await f.admin("PATCH", `/v1/admin/voice/agents/${agent.id}`, { options: { storeTranscripts: true } })).status, 200);
  assert.equal((await f.admin("PATCH", `/v1/admin/voice/agents/${agent.id}`, { secrets: { webhookUrl: other } })).status, 200);
  // A required secret cannot be cleared; an optional one can.
  assert.equal((await f.admin("PATCH", `/v1/admin/voice/agents/${agent.id}`, { secrets: { webhookUrl: null } })).status, 400);
  const withHeaders = await f.generic();
  assert.equal(withHeaders.agent.secrets.headers.set, true);
  const cleared = await f.admin("PATCH", `/v1/admin/voice/agents/${withHeaders.agent.id}`, { secrets: { headers: null } });
  assert.equal(cleared.status, 200);
  assert.deepEqual((await cleared.json()).agent.secrets.headers, { set: false, hint: null });
  // A bad value is refused without echoing it.
  const bad = await f.admin("PATCH", `/v1/admin/voice/agents/${agent.id}`, { secrets: { webhookUrl: "http://127.0.0.1/secret-path-value" } });
  assert.equal(bad.status, 400);
  assert.ok(!(await bad.text()).includes("secret-path-value"));
  assert.equal((await f.admin("PATCH", `/v1/admin/voice/agents/${agent.id}`, { secrets: { nope: "x" } })).status, 400);
  assert.equal((await f.admin("PATCH", `/v1/admin/voice/agents/${agent.id}`, {})).status, 400);
});

test("the SSRF guard refuses unsafe vendor addresses", async (t) => {
  const refused = [
    "http://voice.tuningresearch.com/x", "https://localhost/x", "https://127.0.0.1/x", "https://[::1]/x", "https://10.0.0.5/x",
    "https://2130706433/x", "https://0x7f.1/x", "https://service.internal/x", "https://printer.local/x", "https://intranet/x",
    "https://user:pass@voice.tuningresearch.com/x", "https://a.example.test/" + "x".repeat(500), "ftp://voice.tuningresearch.com/x",
    "not a url", "https://voice.tuningresearch.com/a b", "https://169.254.169.254/latest", "https://host.localhost/x",
  ];
  for (const url of refused) assert.equal(checkVendorUrl(url).ok, false, url.slice(0, 60));
  assert.equal(checkVendorUrl(HOOK_URL).ok, true);
  assert.equal(checkVendorUrl("http://localhost:8788/x").ok, false);
  assert.equal(checkVendorUrl("http://localhost:8788/x", true).ok, true);
  const f = await fixture(t);
  for (const url of ["http://voice.tuningresearch.com/x", "https://10.1.2.3/x", "https://u:p@voice.tuningresearch.com/x"]) {
    const response = await f.admin("POST", "/v1/admin/voice/agents", { name: "Bad", provider: "tuning_voice", secrets: { webhookUrl: url } });
    assert.equal(response.status, 400, url);
  }
  assert.equal((await f.calls()).length, 0);
  assert.equal((await f.admin("POST", "/v1/admin/voice/agents", { name: "Bad", provider: "unknown", secrets: {} })).status, 400);
});

test("a saved URL is re-checked at send time and redirects are never followed", async (t) => {
  const f = await fixture(t);
  const { agent } = await f.tuning();
  const customer = await f.customer("Asha", PHONE);
  f.state.answer = () => new Response(null, { status: 302, headers: { Location: "https://internal.example.test/" } });
  const result = await (await f.admin("POST", "/v1/admin/voice/calls", { agentId: agent.id, customerIds: [customer.id] })).json();
  assert.deepEqual(result.results, [{ customerId: customer.id, status: "failed", reason: "redirect_blocked" }]);
  assert.equal(f.state.calls.length, 1);
  assert.equal(f.state.calls[0].redirect, "manual");
});

test("Tuning dispatch: lead shape, idempotency key, array batching, no secrets in logs or responses", async (t) => {
  const f = await fixture(t);
  const { agent } = await f.tuning();
  const asha = await f.customer("Asha Example", PHONE);
  const ravi = await f.customer("Ravi Example", "9876500002");
  const response = await f.admin("POST", "/v1/admin/voice/calls", { agentId: agent.id, customerIds: [asha.id, ravi.id], note: "Ask about renewal\u0007" });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.results.map((entry) => entry.status), ["queued", "queued"]);
  // One batched request carrying both leads.
  assert.equal(f.state.calls.length, 1);
  const call = f.state.calls[0];
  assert.equal(call.url, HOOK_URL);
  assert.equal(call.method, "POST");
  assert.equal(call.headers["Content-Type"], "application/json");
  assert.match(call.headers["Idempotency-Key"], /^lk-[0-9a-f]{40}$/);
  assert.ok(call.headers["Idempotency-Key"].length <= 100);
  assert.equal(Array.isArray(call.body), true);
  assert.equal(call.body.length, 2);
  assert.deepEqual(Object.keys(call.body[0]).sort(), ["linekeep_request_id", "name", "note", "phone", "source"]);
  assert.equal(call.body[0].phone, PHONE_E164);
  assert.equal(call.body[0].name, "Asha Example");
  assert.equal(call.body[0].note, "Ask about renewal");
  assert.equal(call.body[0].source, "linekeep");
  assert.ok(!("linekeep_test" in call.body[0]));
  const rows = await f.calls();
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.status), ["queued", "queued"]);
  assert.deepEqual(call.body.map((lead) => lead.linekeep_request_id).sort(), rows.map((row) => row.request_id).sort());
  assert.ok(rows.every((row) => row.direction === "placed" && row.requested_by === "local"));
  // The note is kept on the call (for its detail), and never sent anywhere but the vendor.
  assert.deepEqual(rows.map((row) => row.request_note), ["Ask about renewal", "Ask about renewal"]);
  // A single customer goes out as a plain object.
  const solo = await f.customer("Solo Example", "9876500003");
  await f.admin("POST", "/v1/admin/voice/calls", { agentId: agent.id, customerIds: [solo.id] });
  assert.equal(Array.isArray(f.state.calls[1].body), false);
  // The webhook token never appears in logs, responses, errors or activity.
  const everything = JSON.stringify([f.logs, body, await f.activity()]);
  assert.ok(!everything.includes(HOOK_TOKEN));
});

test("dispatch failures mark the calls failed with fixed reason codes, never vendor text or the address", async (t) => {
  const f = await fixture(t);
  const { agent } = await f.tuning();
  const customers = [];
  for (let index = 0; index < 5; index++) customers.push(await f.customer(`Person ${index}`, `98765000${10 + index}`));
  const cases = [
    [() => new Response("SECRET vendor text", { status: 404 }), "vendor_url_invalid"],
    [() => new Response("SECRET vendor text", { status: 409 }), "vendor_flow_off"],
    [() => new Response("SECRET vendor text", { status: 400 }), "vendor_rejected"],
    [() => new Response("SECRET vendor text", { status: 503 }), "vendor_unavailable"],
    [() => { throw new TypeError("connect failed to voice.tuningresearch.com"); }, "network_error"],
  ];
  for (const [index, [answer, reason]] of cases.entries()) {
    f.state.answer = answer;
    const response = await f.admin("POST", "/v1/admin/voice/calls", { agentId: agent.id, customerIds: [customers[index].id] });
    const text = await response.text();
    assert.ok(!text.includes("SECRET") && !text.includes("tuningresearch") && !text.includes(HOOK_TOKEN), reason);
    assert.deepEqual(JSON.parse(text).results, [{ customerId: customers[index].id, status: "failed", reason }]);
  }
  const rows = await f.calls();
  assert.deepEqual(rows.map((row) => [row.status, row.error_code]), [["failed", "vendor_url_invalid"], ["failed", "vendor_flow_off"], ["failed", "vendor_rejected"], ["failed", "vendor_unavailable"], ["failed", "network_error"]]);
  // 5xx and network errors are retried once with the same Idempotency-Key.
  const retried = f.state.calls.filter((call) => call.headers["Idempotency-Key"] === f.state.calls[3].headers["Idempotency-Key"]);
  assert.equal(retried.length, 2);
  // A failed customer can be called again at once: failed calls do not block.
  f.state.answer = () => new Response("{}", { status: 202 });
  const again = await (await f.admin("POST", "/v1/admin/voice/calls", { agentId: agent.id, customerIds: [customers[0].id] })).json();
  assert.equal(again.results[0].status, "queued");
});

test("a request is skipped for archived, unreachable and recently requested customers, and for a disabled agent", async (t) => {
  const f = await fixture(t);
  const { agent } = await f.tuning();
  const live = await f.customer("Live", PHONE);
  const gone = await f.customer("Gone", "9876500004");
  assert.equal((await f.admin("DELETE", `/v1/admin/customers/${gone.id}`)).status, 200);
  const first = await (await f.admin("POST", "/v1/admin/voice/calls", { agentId: agent.id, customerIds: [live.id, gone.id, "cus_missing"] })).json();
  assert.deepEqual(first.results, [
    { customerId: live.id, status: "queued" },
    { customerId: gone.id, status: "skipped", reason: "customer_unavailable" },
    { customerId: "cus_missing", status: "skipped", reason: "customer_unavailable" },
  ]);
  const second = await (await f.admin("POST", "/v1/admin/voice/calls", { agentId: agent.id, customerIds: [live.id] })).json();
  assert.deepEqual(second.results, [{ customerId: live.id, status: "skipped", reason: "already_requested" }]);
  assert.equal(f.state.calls.length, 1);
  // After the 30 minute window the customer can be called again.
  await f.DB.prepare("UPDATE voice_calls SET requested_at = '2000-01-01T00:00:00.000Z'").run();
  assert.equal((await (await f.admin("POST", "/v1/admin/voice/calls", { agentId: agent.id, customerIds: [live.id] })).json()).results[0].status, "queued");
  assert.equal((await f.admin("PATCH", `/v1/admin/voice/agents/${agent.id}`, { enabled: false })).status, 200);
  const disabled = await f.admin("POST", "/v1/admin/voice/calls", { agentId: agent.id, customerIds: [live.id] });
  assert.equal(disabled.status, 409);
  assert.equal((await f.admin("POST", "/v1/admin/voice/calls", { agentId: "vag_00000000-0000-4000-8000-000000000000", customerIds: [live.id] })).status, 404);
  // Limits: 1..25 customers, note up to 500 characters.
  assert.equal((await f.admin("POST", "/v1/admin/voice/calls", { agentId: agent.id, customerIds: [] })).status, 400);
  assert.equal((await f.admin("POST", "/v1/admin/voice/calls", { agentId: agent.id, customerIds: Array.from({ length: 26 }, (_, i) => `c${i}`) })).status, 400);
  assert.equal((await f.admin("POST", "/v1/admin/voice/calls", { agentId: agent.id, customerIds: ["x"], note: "n".repeat(501) })).status, 400);
});

test("results: right token accepted, wrong or missing token and unknown agent answer identically", async (t) => {
  const f = await fixture(t);
  const { agent, token } = await f.tuning();
  const body = { call_id: "c1", status: "completed", phone: PHONE_E164 };
  const ok = await f.hook(agent.id, body, { token });
  assert.equal(ok.status, 200);
  const { requestId: _ignored, ...accepted } = await ok.json();
  assert.deepEqual(accepted, { accepted: 1, duplicate: 0 });
  const viaHeader = await f.hook(agent.id, { ...body, call_id: "c2" }, { token, header: "x-linekeep" });
  assert.equal(viaHeader.status, 200);
  const attempts = [
    await f.hook(agent.id, body, { token: "lkv_" + "0".repeat(64) }),
    await f.hook(agent.id, body, {}),
    await f.hook(agent.id, body, { token: token.slice(0, -1) }),
    await f.hook("vag_00000000-0000-4000-8000-000000000000", body, { token }),
    await f.hook("not-an-agent-id", body, { token }),
  ];
  const shapes = [];
  for (const response of attempts) {
    assert.equal(response.status, 401);
    const text = await response.text();
    shapes.push(text.replace(/req_[0-9a-f-]+/, "REQ"));
  }
  assert.equal(new Set(shapes).size, 1);
  assert.equal(attempts[0].headers.get("WWW-Authenticate"), attempts[3].headers.get("WWW-Authenticate"));
  // A disabled agent is indistinguishable from a wrong token.
  await f.admin("PATCH", `/v1/admin/voice/agents/${agent.id}`, { enabled: false });
  const disabled = await f.hook(agent.id, body, { token });
  assert.equal(disabled.status, 401);
  assert.equal((await disabled.text()).replace(/req_[0-9a-f-]+/, "REQ"), shapes[0]);
  // Not behind Cloudflare Access, so it works without an admin credential and ignores the admin's own secret.
  assert.equal((await f.hook(agent.id, body, { token: adminSecret })).status, 401);
});

test("rotating the token shows the new one once and invalidates the old one", async (t) => {
  const f = await fixture(t);
  const { agent, token } = await f.tuning();
  const rotated = await f.admin("POST", `/v1/admin/voice/agents/${agent.id}/rotate-token`);
  assert.equal(rotated.status, 200);
  const next = await rotated.json();
  assert.match(next.token, /^lkv_[0-9a-f]{64}$/);
  assert.notEqual(next.token, token);
  assert.equal(next.agent.setup.find((block) => block.id === "header").value, `Authorization: Bearer ${next.token}`);
  const body = { call_id: "r1", status: "completed", phone: PHONE_E164 };
  assert.equal((await f.hook(agent.id, body, { token })).status, 401);
  assert.equal((await f.hook(agent.id, body, { token: next.token })).status, 200);
  const later = await (await f.admin("GET", "/v1/admin/voice/agents")).text();
  assert.ok(!later.includes(next.token));
  assert.equal((await f.admin("POST", "/v1/admin/voice/agents/vag_00000000-0000-4000-8000-000000000000/rotate-token")).status, 404);
});

test("a result completes our queued call, and a redelivery changes nothing", async (t) => {
  const f = await fixture(t);
  const { agent, token } = await f.tuning();
  const customer = await f.customer("Asha Example", PHONE);
  await f.admin("POST", "/v1/admin/voice/calls", { agentId: agent.id, customerIds: [customer.id] });
  const [queued] = await f.calls();
  const payload = f.tuningResult(queued.request_id);
  const first = await f.hook(agent.id, payload, { token });
  assert.equal(first.status, 200);
  assert.equal((await first.json()).duplicate, 0);
  let rows = await f.calls();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, queued.id);
  assert.equal(rows[0].customer_id, customer.id);
  assert.equal(rows[0].status, "completed");
  assert.equal(rows[0].external_call_id, "call_001");
  assert.equal(rows[0].duration_seconds, 95);
  assert.equal(rows[0].summary, FAKE_SUMMARY);
  assert.equal(rows[0].outcome, "Interested");
  assert.equal(rows[0].qa_score, 88);
  assert.deepEqual(JSON.parse(rows[0].extracted), { interested: true, budget: 250000 });
  assert.equal(rows[0].started_at, "2026-12-05T10:00:00.000Z");
  // Transcripts are not kept unless the agent opts in.
  assert.equal(rows[0].transcript, null);
  assert.equal(rows[0].recording_url, "https://files.example.test/rec1.mp3");
  const again = await f.hook(agent.id, payload, { token });
  assert.equal((await again.json()).duplicate, 1);
  rows = await f.calls();
  assert.equal(rows.length, 1);
  // The vendor retrying our call under a new id does not overwrite the first result.
  assert.equal((await f.hook(agent.id, f.tuningResult(queued.request_id, { call_id: "call_002" }), { token })).status, 200);
  assert.equal((await f.calls()).length, 2);
  // An out-of-order "in progress" report never downgrades a finished call.
  await f.hook(agent.id, f.tuningResult(queued.request_id, { status: "ringing" }), { token });
  assert.equal((await f.calls("external_call_id = 'call_001'"))[0].status, "completed");
  const events = (await f.activity()).filter((row) => row.action === "call_completed");
  assert.equal(events.length, 2);
  assert.deepEqual(events[0].details, { agent: "Sales caller", status: "completed", outcome: "Interested" });
  assert.equal(events[0].target_id, customer.id);
  const listed = await (await f.admin("GET", `/v1/admin/customers/${customer.id}/voice-calls`)).json();
  assert.equal(listed.items.length, 2);
  const detail = await (await f.admin("GET", `/v1/admin/voice/calls/${queued.id}`)).json();
  assert.equal(detail.call.customer.id, customer.id);
  assert.equal(detail.call.transcript, null);
  assert.equal(detail.call.recording.stored, false);
});

test("a result is matched to the customer by phone when there is no request id, and an unknown inbound number creates one", async (t) => {
  const f = await fixture(t);
  const { agent, token } = await f.tuning();
  const customer = await f.customer("Known", PHONE);
  const byPhone = await f.hook(agent.id, { call_id: "in1", call_type: "inbound", status: "completed", phone: "0" + PHONE, summary: "x" }, { token });
  assert.equal(byPhone.status, 200);
  const [row] = await f.calls("external_call_id = 'in1'");
  assert.equal(row.customer_id, customer.id);
  assert.equal(row.direction, "received");
  // Unknown inbound number: a customer is created, assigned to the default handler.
  const employee = (await (await f.admin("POST", "/v1/admin/employees", { name: "Default Handler" })).json()).employee;
  assert.equal((await f.admin("PUT", "/v1/admin/settings/whatsapp", { defaultHandlerId: employee.id })).status, 200);
  const created = await f.hook(agent.id, { call_id: "in2", call_type: "inbound", status: "completed", phone: "9123456780", name: "New Caller" }, { token });
  assert.equal(created.status, 200);
  const made = await f.DB.prepare("SELECT * FROM customers WHERE phone_key = '9123456780'").first();
  assert.equal(made.name, "New Caller");
  assert.equal(made.source, "ai_call");
  const handlers = (await f.DB.prepare("SELECT employee_id FROM customer_employees WHERE customer_id = ?").bind(made.id).all()).results;
  assert.deepEqual(handlers.map((entry) => entry.employee_id), [employee.id]);
  assert.equal((await f.calls("external_call_id = 'in2'"))[0].customer_id, made.id);
  const customerEvents = (await f.DB.prepare("SELECT action, details FROM activity_log WHERE category = 'customer' AND target_id = ? ORDER BY occurred_at, id").bind(made.id).all()).results;
  assert.deepEqual(customerEvents.map((event) => event.action), ["created", "assigned"]);
  assert.equal(JSON.parse(customerEvents[0].details).source, "ai_call_inbound");
  // A second call from the same number reuses the customer.
  await f.hook(agent.id, { call_id: "in3", call_type: "inbound", status: "completed", phone: "9123456780" }, { token });
  assert.equal((await f.DB.prepare("SELECT COUNT(*) AS n FROM customers WHERE phone_key = '9123456780'").first()).n, 1);
  // With the option off, an unknown number is stored without a customer.
  await f.admin("PATCH", `/v1/admin/voice/agents/${agent.id}`, { options: { createCustomers: false } });
  await f.hook(agent.id, { call_id: "in4", call_type: "inbound", status: "completed", phone: "9123456781" }, { token });
  assert.equal((await f.DB.prepare("SELECT COUNT(*) AS n FROM customers WHERE phone_key = '9123456781'").first()).n, 0);
  assert.equal((await f.calls("external_call_id = 'in4'"))[0].customer_id, null);
  // A call we placed to an unknown number never creates a customer.
  await f.admin("PATCH", `/v1/admin/voice/agents/${agent.id}`, { options: { createCustomers: true } });
  await f.hook(agent.id, { call_id: "out9", call_type: "outbound", status: "completed", phone: "9123456782" }, { token });
  assert.equal((await f.DB.prepare("SELECT COUNT(*) AS n FROM customers WHERE phone_key = '9123456782'").first()).n, 0);
});

test("result validation: field-level reasons, size and count limits, bounded stored text", async (t) => {
  const f = await fixture(t);
  const { agent, token } = await f.tuning();
  const reject = async (body, expect, options = {}) => {
    const response = await f.hook(agent.id, body, { token, ...options });
    assert.equal(response.status, expect, JSON.stringify(body).slice(0, 80));
    return response;
  };
  const noId = await reject({ status: "completed" }, 400);
  const message = (await noId.json()).error.message;
  assert.match(message, /externalCallId/);
  await reject(null, 400);
  await reject("text", 400);
  await reject([], 400);
  await reject(Array.from({ length: 26 }, (_, i) => ({ call_id: `a${i}`, status: "completed" })), 400);
  await reject(null, 400, { raw: "{not json" });
  const echoed = await reject([{ call_id: "ok1", status: "completed" }, { call_id: "x".repeat(300), status: "SECRET-BODY-VALUE" }], 400);
  const text = await echoed.text();
  assert.match(text, /Result 2/);
  assert.ok(!text.includes("SECRET-BODY-VALUE"));
  assert.equal((await f.calls()).length, 0, "an invalid batch stores nothing");
  const ok = await reject(Array.from({ length: 25 }, (_, i) => ({ call_id: `b${i}`, status: "completed" })), 200);
  assert.equal((await ok.json()).accepted, 25);
  // Body larger than 256 KB.
  await reject({ call_id: "big", status: "completed", transcript: "t".repeat(300_000) }, 413);
  // Stored text is bounded and cleaned; extracted keeps primitives and at most 30 keys; only https recordings are kept.
  const extracted = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`field${i}`, i % 2 ? "v".repeat(900) : i]));
  extracted.nested = { a: 1 };
  extracted.list = ["a", "b"];
  await reject({
    call_id: "limits", status: "completed", phone: PHONE_E164, summary: "s\u0000um\u202emary".padEnd(9000, "s"), disposition: "d".repeat(500),
    extracted, qa_score: 140, duration_seconds: -5, recording_url: "http://files.example.test/rec.mp3",
  }, 200);
  const [row] = await f.calls("external_call_id = 'limits'");
  assert.equal(row.summary.length, 4000);
  assert.ok(!/[\u0000\u202e]/.test(row.summary));
  assert.equal(row.outcome.length, 200);
  const stored = JSON.parse(row.extracted);
  assert.equal(Object.keys(stored).length, 30);
  assert.ok(Object.values(stored).every((value) => typeof value !== "object" || value === null));
  assert.ok(Object.values(stored).every((value) => typeof value !== "string" || value.length <= 500));
  assert.equal(row.qa_score, null);
  assert.equal(row.duration_seconds, null);
  assert.equal(row.recording_url, null);
  // Wrong content type for JSON is refused before the endpoint.
  const form = await f.request(`/v1/webhooks/voice/${agent.id}`, { method: "POST", headers: { "Content-Type": "text/plain", Authorization: `Bearer ${token}` }, body: "x" });
  assert.equal(form.status, 400);
});

test("the result endpoint is rate limited per agent", async (t) => {
  const f = await fixture(t);
  const { agent, token } = await f.tuning();
  await f.DB.prepare("INSERT INTO voice_rate_counters (agent_id, window_start, count) VALUES (?, ?, 300)").bind(agent.id, new Date().toISOString()).run();
  const limited = await f.hook(agent.id, { call_id: "r", status: "completed" }, { token });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("Retry-After")) >= 1);
  // A wrong token never counts against the limit.
  const wrong = await f.hook(agent.id, { call_id: "r" }, { token: "wrong" });
  assert.equal(wrong.status, 401);
});

test("the result endpoint answers 404 when the customers feature is off", async (t) => {
  const f = await fixture(t);
  const { agent, token } = await f.tuning();
  assert.equal((await f.admin("PUT", "/v1/admin/settings/features", { customers: false, whatsapp: false })).status, 200);
  const response = await f.hook(agent.id, { call_id: "c", status: "completed" }, { token });
  assert.equal(response.status, 404);
  assert.equal((await response.json()).error.code, "feature_disabled");
  assert.equal((await f.hook(agent.id, { call_id: "c" }, { token: "wrong" })).status, 401);
});

test("generic webhook: body template rendering, headers as secrets, one request per customer", async (t) => {
  const f = await fixture(t);
  const { agent, token } = await f.generic();
  assert.equal(agent.secrets.headers.set, true);
  assert.ok(!JSON.stringify(agent).includes("GENERIC-SECRET-HEADER-VALUE"));
  assert.ok(!JSON.stringify(agent).includes("SECRETPATH"));
  const employee = (await (await f.admin("POST", "/v1/admin/employees", { name: "Handler Person" })).json()).employee;
  const a = (await (await f.admin("POST", "/v1/admin/customers", { name: 'Quote "Asha" \\ Example', phone: PHONE, employeeIds: [employee.id] })).json()).customer;
  const b = await f.customer("Second", "9876500002");
  await f.admin("POST", "/v1/admin/voice/calls", { agentId: agent.id, customerIds: [a.id, b.id], note: "Line one\nLine two" });
  assert.equal(f.state.calls.length, 2);
  const [first, second] = f.state.calls;
  assert.equal(first.url, GENERIC_URL);
  assert.equal(first.headers.Authorization, "Bearer GENERIC-SECRET-HEADER-VALUE");
  assert.equal(first.headers["X-Team"], "sales");
  assert.equal(first.headers["Content-Type"], "application/json");
  const rows = await f.calls();
  const forA = f.state.calls.find((call) => call.body.contact.phone === PHONE_E164);
  // Placeholder values are inserted as data, so quotes and backslashes cannot break the JSON or add fields.
  assert.equal(forA.body.contact.name, 'Quote "Asha" \\ Example');
  assert.equal(forA.body.note, "Line one\nLine two");
  assert.equal(forA.body.handler, "Handler Person");
  assert.equal(forA.body.cid, a.id);
  assert.equal(forA.headers["Idempotency-Key"], forA.body.ref);
  assert.ok(rows.some((row) => row.request_id === forA.body.ref));
  assert.equal(second.body.handler, "");
  // The mapping reads the vendor's own shape.
  const result = await f.hook(agent.id, {
    data: { id: 777, ref: forA.body.ref, state: "No-Answer", number: PHONE, seconds: "12", notes: "short", result: "Voicemail", qa: "71.5", audio: "https://files.example.test/a.mp3", text: "T", answers: { ok: true, n: 3 } },
  }, { token });
  assert.equal(result.status, 200);
  const [done] = await f.calls("request_id = ?", forA.body.ref);
  assert.equal(done.status, "no_answer");
  assert.equal(done.external_call_id, "777");
  assert.equal(done.duration_seconds, 12);
  assert.equal(done.qa_score, 71.5);
  assert.equal(done.outcome, "Voicemail");
  assert.deepEqual(JSON.parse(done.extracted), { ok: true, n: 3 });
  assert.equal(done.customer_id, a.id);
});

test("generic template and mapping validation", async (t) => {
  assert.equal(parseBodyTemplate('{"a":"{{customer.name}}","b":["{{ note }}"]}').ok, true);
  assert.equal(parseBodyTemplate('{"a":"{{secret.thing}}"}').ok, false);
  assert.equal(parseBodyTemplate("[1,").ok, false);
  assert.equal(parseBodyTemplate('"text"').ok, false);
  assert.equal(parseBodyTemplate(JSON.stringify({ a: "x".repeat(7000) })).ok, false);
  assert.deepEqual(renderTemplate({ "{{note}}": "{{note}} / {{customer.name}}", n: 5 }, { note: "N", "customer.name": "C" }), { "{{note}}": "N / C", n: 5 });
  assert.equal(isValidPath("a.b[0].c"), true);
  for (const bad of ["", "a..b", "__proto__.x", "a.constructor", "a[b]", "a b"]) assert.equal(isValidPath(bad), false, bad);
  assert.equal(readPath({ a: { b: [{ c: 5 }] } }, "a.b[0].c"), 5);
  assert.equal(readPath({}, "toString"), undefined);
  assert.equal(readPath({ a: 1 }, "a.length"), undefined);
  const f = await fixture(t);
  const base = { name: "G", provider: "generic_webhook", secrets: { url: GENERIC_URL } };
  const template = '{"p":"{{customer.phone}}"}';
  const make = (config, secrets) => f.admin("POST", "/v1/admin/voice/agents", { ...base, secrets: { ...base.secrets, ...secrets }, config });
  assert.equal((await make({ bodyTemplate: template })).status, 400, "a call id or request id mapping is required");
  assert.equal((await make({ bodyTemplate: template, mapExternalCallId: "id" })).status, 201);
  assert.equal((await make({ bodyTemplate: '{"p":"{{nope}}"}', mapExternalCallId: "id" })).status, 400);
  assert.equal((await make({ bodyTemplate: template, mapExternalCallId: "__proto__" })).status, 400);
  assert.equal((await make({ bodyTemplate: template, mapExternalCallId: "id" }, { headers: "Host: evil.example.test" })).status, 400);
  assert.equal((await make({ bodyTemplate: template, mapExternalCallId: "id" }, { headers: "no colon here" })).status, 400);
  assert.equal((await make({ bodyTemplate: template, mapExternalCallId: "id" }, { headers: "X-A: 1\r\nX-B: 2" })).status, 201);
});

test("test calls are marked, need an enabled agent, and appear as unassigned calls", async (t) => {
  const f = await fixture(t);
  const { agent, token } = await f.tuning();
  const bad = await f.admin("POST", `/v1/admin/voice/agents/${agent.id}/test`, { phone: "12" });
  assert.equal(bad.status, 400);
  const sent = await f.admin("POST", `/v1/admin/voice/agents/${agent.id}/test`, { phone: PHONE });
  assert.equal(sent.status, 200);
  const result = await sent.json();
  assert.equal(result.status, "queued");
  assert.equal(f.state.calls.length, 1);
  assert.equal(f.state.calls[0].body.linekeep_test, true);
  assert.equal(f.state.calls[0].body.phone, PHONE_E164);
  assert.match(f.state.calls[0].body.name, /Linekeep test/);
  const [row] = await f.calls();
  assert.equal(row.customer_id, null);
  const detail = await (await f.admin("GET", `/v1/admin/voice/calls/${row.id}`)).json();
  assert.equal(detail.call.isTest, true);
  f.state.answer = () => new Response("no", { status: 404 });
  const failed = await (await f.admin("POST", `/v1/admin/voice/agents/${agent.id}/test`, { phone: PHONE })).json();
  assert.deepEqual([failed.status, failed.reason], ["failed", "vendor_url_invalid"]);
  await f.admin("PATCH", `/v1/admin/voice/agents/${agent.id}`, { enabled: false });
  assert.equal((await f.admin("POST", `/v1/admin/voice/agents/${agent.id}/test`, { phone: PHONE })).status, 409);
  assert.equal(token.length > 0, true);
});

test("recordings are copied into private storage only when the agent is set to", async (t) => {
  const f = await fixture(t);
  const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  f.state.recordings.set("/rec1.mp3", { bytes, type: "audio/mpeg" });
  f.state.recordings.set("/redirect.mp3", { redirect: "https://files.example.test/rec1.mp3" });
  f.state.recordings.set("/html.mp3", { bytes, type: "text/html" });
  f.state.recordings.set("/huge.mp3", { bytes: new Uint8Array(26 * 1024 * 1024), type: "audio/mpeg" });
  const { agent, token } = await f.tuning();
  await f.hook(agent.id, f.tuningResult(null, { call_id: "keep0" }), { token });
  assert.equal((await f.RECORDINGS.list({ prefix: "voice-recordings/" })).objects.length, 0);
  assert.equal((await f.calls("external_call_id = 'keep0'"))[0].recording_key, null);
  await f.admin("PATCH", `/v1/admin/voice/agents/${agent.id}`, { options: { storeRecordings: true, storeTranscripts: true } });
  await f.hook(agent.id, f.tuningResult(null, { call_id: "keep1", recording_url: "https://files.example.test/redirect.mp3" }), { token });
  const [stored] = await f.calls("external_call_id = 'keep1'");
  assert.equal(stored.recording_key, `voice-recordings/${stored.id}.mp3`);
  assert.equal(stored.transcript, "Bot: hello\nCustomer: hi");
  assert.deepEqual([...new Uint8Array(await (await f.RECORDINGS.get(stored.recording_key)).arrayBuffer())], [...bytes]);
  // Served through the admin endpoint, with range support; never exposes the vendor link.
  const played = await f.admin("GET", `/v1/admin/voice/calls/${stored.id}/recording`);
  assert.equal(played.status, 200);
  assert.equal(played.headers.get("Content-Type"), "audio/mpeg");
  assert.deepEqual([...new Uint8Array(await played.arrayBuffer())], [...bytes]);
  const unauthenticated = await f.request(`/v1/admin/voice/calls/${stored.id}/recording`);
  assert.equal(unauthenticated.status, 401);
  const detail = await (await f.admin("GET", `/v1/admin/voice/calls/${stored.id}`)).json();
  assert.deepEqual(detail.call.recording, { stored: true, url: `/v1/admin/voice/calls/${stored.id}/recording`, mayExpire: false });
  assert.equal(detail.call.transcript, "Bot: hello\nCustomer: hi");
  // Non-audio, oversize and http recordings are not copied.
  for (const [id, path] of [["bad1", "/html.mp3"], ["bad2", "/huge.mp3"], ["bad3", "/missing.mp3"]]) {
    await f.hook(agent.id, f.tuningResult(null, { call_id: id, recording_url: `https://files.example.test${path}` }), { token });
    assert.equal((await f.calls("external_call_id = ?", id))[0].recording_key, null, id);
  }
  assert.equal((await f.RECORDINGS.list({ prefix: "voice-recordings/" })).objects.length, 1);
  // Not copied: the endpoint returns the vendor's https link and says it may expire, rather than redirecting.
  const [plain] = await f.calls("external_call_id = 'bad3'");
  const link = await f.admin("GET", `/v1/admin/voice/calls/${plain.id}/recording`);
  assert.equal(link.status, 200);
  const { requestId: _request, ...shown } = await link.json();
  assert.deepEqual(shown, { stored: false, url: "https://files.example.test/missing.mp3", mayExpire: true });
  assert.equal((await f.admin("GET", "/v1/admin/voice/calls/vcl_00000000-0000-4000-8000-000000000000/recording")).status, 404);
});

test("the list filters by agent, customer, status, direction and IST dates, and pages with a cursor", async (t) => {
  const f = await fixture(t);
  const one = await f.tuning();
  const two = await f.generic();
  const customer = await f.customer("Filtered", PHONE);
  for (let index = 0; index < 5; index++) {
    await f.hook(one.agent.id, { call_id: `p${index}`, status: index % 2 ? "failed" : "completed", phone: PHONE_E164, call_type: index === 4 ? "inbound" : "outbound" }, { token: one.token });
  }
  await f.hook(two.agent.id, { data: { id: "g1", state: "busy", number: PHONE } }, { token: two.token });
  await f.DB.prepare("UPDATE voice_calls SET requested_at = ? WHERE external_call_id = 'p0'").bind("2026-01-02T20:00:00.000Z").run();
  const list = async (query) => (await (await f.admin("GET", `/v1/admin/voice/calls${query}`)).json());
  assert.equal((await list("")).items.length, 6);
  assert.equal((await list(`?agentId=${two.agent.id}`)).items.length, 1);
  assert.equal((await list(`?customerId=${customer.id}`)).items.length, 6);
  assert.equal((await list("?status=failed")).items.length, 2);
  // p4 said inbound; the generic result carried no request id, so it counts as received too.
  assert.equal((await list("?direction=received")).items.length, 2);
  // 2026-01-02T20:00Z is 2026-01-03 01:30 IST.
  assert.equal((await list("?from=2026-01-03&to=2026-01-03")).items.length, 1);
  assert.equal((await list("?from=2026-01-02&to=2026-01-02")).items.length, 0);
  assert.equal((await f.admin("GET", "/v1/admin/voice/calls?status=bogus")).status, 400);
  assert.equal((await f.admin("GET", "/v1/admin/voice/calls?cursor=garbage")).status, 400);
  assert.equal((await f.admin("GET", "/v1/admin/voice/calls?from=2026-13-40")).status, 400);
  const page1 = await list("?limit=4");
  assert.equal(page1.items.length, 4);
  assert.ok(page1.nextCursor);
  const page2 = await list(`?limit=4&cursor=${page1.nextCursor}`);
  assert.equal(page2.items.length, 2);
  assert.equal(page2.nextCursor, null);
  assert.equal(new Set([...page1.items, ...page2.items].map((item) => item.id)).size, 6);
  assert.equal((await f.admin("GET", "/v1/admin/customers/cus_missing/voice-calls")).status, 404);
});

test("deleting an agent without calls removes it; with calls it is archived, wiped and hidden", async (t) => {
  const f = await fixture(t);
  const empty = await f.tuning();
  const removed = await (await f.admin("DELETE", `/v1/admin/voice/agents/${empty.agent.id}`)).json();
  assert.equal(removed.status, "deleted");
  assert.equal((await f.DB.prepare("SELECT COUNT(*) AS n FROM voice_agents").first()).n, 0);
  const used = await f.tuning();
  await f.hook(used.agent.id, { call_id: "h1", status: "completed", phone: PHONE_E164 }, { token: used.token });
  const archived = await (await f.admin("DELETE", `/v1/admin/voice/agents/${used.agent.id}`)).json();
  assert.equal(archived.status, "archived");
  const row = await f.DB.prepare("SELECT * FROM voice_agents WHERE id = ?").bind(used.agent.id).first();
  assert.equal(row.secrets, null);
  assert.equal(row.enabled, 0);
  assert.ok(row.archived_at);
  assert.equal((await (await f.admin("GET", "/v1/admin/voice/agents")).json()).items.length, 0);
  assert.equal((await f.hook(used.agent.id, { call_id: "h2", status: "completed" }, { token: used.token })).status, 401);
  assert.equal((await f.admin("DELETE", `/v1/admin/voice/agents/${used.agent.id}`)).status, 404);
  assert.equal((await f.admin("PATCH", `/v1/admin/voice/agents/${used.agent.id}`, { name: "x" })).status, 404);
  // History stays readable.
  const history = await (await f.admin("GET", "/v1/admin/voice/calls")).json();
  assert.equal(history.items.length, 1);
  assert.equal(history.items[0].agentName, "Sales caller");
});

test("activity events record counts and names only, never numbers, summaries or transcripts", async (t) => {
  const f = await fixture(t);
  const { agent, token } = await f.tuning({ name: "Event agent" });
  await f.admin("PATCH", `/v1/admin/voice/agents/${agent.id}`, { name: "Event agent 2", secrets: { webhookUrl: `https://voice.tuningresearch.com/api/webhooks/${"a".repeat(32)}` }, options: { storeTranscripts: true } });
  await f.admin("POST", `/v1/admin/voice/agents/${agent.id}/rotate-token`);
  const customer = await f.customer("Asha Example", PHONE);
  await f.admin("POST", "/v1/admin/voice/calls", { agentId: agent.id, customerIds: [customer.id], note: "NOTE-TEXT-private" });
  const [queued] = await f.calls();
  await f.DB.prepare("UPDATE voice_agents SET token_hash = ? WHERE id = ?").bind("0".repeat(64), agent.id).run();
  await f.admin("DELETE", `/v1/admin/voice/agents/${agent.id}`);
  const events = await f.activity();
  assert.deepEqual(events.map((event) => event.action), ["agent_created", "agent_updated", "token_rotated", "call_requested", "agent_deleted"]);
  assert.ok(events.every((event) => event.channel === "admin" && event.actor_type === "admin"));
  assert.deepEqual(events[3].details, { agent: "Event agent 2", requested: 1, queued: 1, skipped: 0, failed: 0 });
  assert.deepEqual(events[1].details.fields.sort(), ["name", "storeTranscripts", "webhookUrl"]);
  const text = JSON.stringify(events);
  for (const secret of [PHONE, PHONE_E164, "NOTE-TEXT-private", FAKE_SUMMARY, HOOK_TOKEN, "Asha"]) assert.ok(!text.includes(secret), secret);
  assert.ok(queued.id);
  // The log accepts the new category and target type (the table was rebuilt for them).
  assert.equal(events[0].target_type, "agent");
});

test("the Activity tab can filter the new category and old activity rows survive the rebuilt table", async (t) => {
  const f = await fixture(t);
  await f.tuning();
  const response = await f.admin("GET", "/v1/admin/activity?category=voice");
  assert.equal(response.status, 200);
  assert.equal((await response.json()).items.length, 1);
  const indexes = (await f.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'activity_log'").all()).results.map((row) => row.name);
  for (const name of ["activity_log_time_idx", "activity_log_actor_idx", "activity_log_category_idx", "activity_log_target_idx"]) assert.ok(indexes.includes(name), name);
});

test("a stored secret that cannot be decrypted is reported, not exposed, and blocks dispatch with a fixed reason", async (t) => {
  const f = await fixture(t);
  const { agent } = await f.tuning();
  const customer = await f.customer("Asha", PHONE);
  const listed = await (await f.admin("GET", "/v1/admin/voice/agents", undefined, { TOKEN_HASH_SECRET: "another-synthetic-secret-with-at-least-32-bytes" })).json();
  assert.deepEqual(listed.items[0].problems, ["secrets_unreadable"]);
  assert.deepEqual(listed.items[0].secrets.webhookUrl, { set: false, hint: null, unreadable: true });
  const sent = await (await f.admin("POST", "/v1/admin/voice/calls", { agentId: agent.id, customerIds: [customer.id] }, { TOKEN_HASH_SECRET: "another-synthetic-secret-with-at-least-32-bytes" })).json();
  assert.deepEqual(sent.results, [{ customerId: customer.id, status: "failed", reason: "not_configured" }]);
  assert.equal(f.state.calls.length, 0);
  // Without an encryption key, saving a secret is refused clearly.
  const refused = await f.admin("POST", "/v1/admin/voice/agents", { name: "N", provider: "tuning_voice", secrets: { webhookUrl: HOOK_URL } }, { TOKEN_HASH_SECRET: "short" });
  assert.equal(refused.status, 503);
});

test("language: one allow-list for the API and the dashboard, shown in the Tuning sample and steps", async (t) => {
  const f = await fixture(t);
  const body = await (await f.admin("GET", "/v1/admin/voice/providers")).json();
  assert.deepEqual(body.languages, [
    { code: "en", name: "English" }, { code: "hi", name: "Hindi" }, { code: "mr", name: "Marathi" }, { code: "ta", name: "Tamil" },
    { code: "te", name: "Telugu" }, { code: "kn", name: "Kannada" }, { code: "bn", name: "Bengali" },
  ]);
  const tuning = body.providers.find((provider) => provider.id === "tuning_voice");
  assert.ok(tuning.setupSteps.some((step) => step.includes("From a variable: {{row.language}}")));
  const created = await f.tuning();
  const lead = JSON.parse(created.agent.setup.find((block) => block.id === "lead").value);
  assert.equal(lead.language, "Hindi");
  assert.match(created.agent.setup.find((block) => block.id === "lead").help, /optional/);
});

test("language: validated, normalised, stored, and sent to Tuning only when set", async (t) => {
  const f = await fixture(t);
  const { agent } = await f.tuning();
  const people = [];
  for (let index = 0; index < 8; index++) people.push(await f.customer(`Person ${index}`, `987650020${index}`));
  const call = (customer, language) => f.admin("POST", "/v1/admin/voice/calls", { agentId: agent.id, customerIds: [customer.id], ...(language === undefined ? {} : { language }) });
  // Unknown values are refused and nothing is sent or stored.
  for (const bad of ["Gujarati", "gu", "hi-IN", "klingon", "Hindi Hindi"]) {
    const refused = await call(people[0], bad);
    assert.equal(refused.status, 400, bad);
    assert.equal((await refused.json()).error.code, "invalid_language");
  }
  assert.equal(f.state.calls.length, 0);
  assert.equal((await f.calls()).length, 0);
  // Absent, empty, null and blank mean the vendor default: no language key at all.
  for (const [index, value] of [undefined, "", null, "   "].entries()) {
    assert.equal((await (await call(people[index], value)).json()).results[0].status, "queued");
    assert.ok(!("language" in f.state.calls.at(-1).body), String(value));
  }
  assert.ok((await f.calls()).every((row) => row.requested_language === null));
  // A code or the English name, in any case, becomes the short code in the database and the English name in the lead.
  for (const [index, [given, code, name]] of [["hi", "hi", "Hindi"], ["MARATHI", "mr", "Marathi"], ["Te", "te", "Telugu"], [" bengali ", "bn", "Bengali"]].entries()) {
    const customer = people[4 + index];
    const result = await (await call(customer, given)).json();
    assert.equal(result.results[0].status, "queued");
    const sent = f.state.calls.at(-1).body;
    assert.equal(sent.language, name);
    const row = await f.DB.prepare("SELECT requested_language FROM voice_calls WHERE customer_id = ?").bind(customer.id).first();
    assert.equal(row.requested_language, code);
    const listed = (await (await f.admin("GET", `/v1/admin/customers/${customer.id}/voice-calls`)).json()).items[0];
    assert.equal(listed.requestedLanguage, code);
  }
  // The same language applies to every customer of a batch, in the one array request.
  const batchA = await f.customer("Batch A", "9876500301");
  const batchB = await f.customer("Batch B", "9876500302");
  const before = f.state.calls.length;
  await f.admin("POST", "/v1/admin/voice/calls", { agentId: agent.id, customerIds: [batchA.id, batchB.id], language: "Tamil" });
  assert.equal(f.state.calls.length, before + 1);
  assert.deepEqual(f.state.calls.at(-1).body.map((lead) => lead.language), ["Tamil", "Tamil"]);
  // The key and value in the lead are exactly {"language": "<English name>"} and nothing else is added.
  assert.deepEqual(Object.keys(f.state.calls.at(-1).body[0]).sort(), ["language", "linekeep_request_id", "name", "phone", "source"]);
  // Test calls carry no language.
  const test = await f.admin("POST", `/v1/admin/voice/agents/${agent.id}/test`, { phone: PHONE });
  assert.equal(test.status, 200);
  assert.ok(!("language" in f.state.calls.at(-1).body));
});

test("language: the generic provider gets {{language}} and {{language.code}}, empty when absent", async (t) => {
  const f = await fixture(t);
  const { agent } = await f.generic({ config: {
    bodyTemplate: '{"ref":"{{request.id}}","lang":"{{language}}","code":"{{language.code}}"}',
    mapExternalCallId: "id",
  } });
  const withLanguage = await f.customer("With", "9876500401");
  const without = await f.customer("Without", "9876500402");
  await f.admin("POST", "/v1/admin/voice/calls", { agentId: agent.id, customerIds: [withLanguage.id], language: "telugu" });
  assert.deepEqual([f.state.calls.at(-1).body.lang, f.state.calls.at(-1).body.code], ["Telugu", "te"]);
  await f.admin("POST", "/v1/admin/voice/calls", { agentId: agent.id, customerIds: [without.id] });
  assert.deepEqual([f.state.calls.at(-1).body.lang, f.state.calls.at(-1).body.code], ["", ""]);
  const refused = await f.admin("POST", "/v1/admin/voice/agents", { name: "Typo", provider: "generic_webhook", secrets: { url: GENERIC_URL },
    config: { bodyTemplate: '{"l":"{{languages}}"}', mapExternalCallId: "id" } });
  assert.equal(refused.status, 400);
  const guide = (await (await f.admin("GET", "/v1/admin/voice/providers")).json()).providers.find((provider) => provider.id === "generic_webhook");
  assert.match(guide.fields.find((field) => field.key === "bodyTemplate").help, /\{\{language\}\}/);
});
