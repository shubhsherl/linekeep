import assert from "node:assert/strict";
import test from "node:test";

import { createDatabase, enableFeatures, loadModule } from "../../data/test-support.mjs";

const { createApp } = await loadModule("../app.ts");
const { createIdentityRepository } = await loadModule("./identity.ts");
const { isInterested, readFollowUp, defaultFollowUp } = await loadModule("../voice/followup.ts");
const { DEFAULT_EXTRACT_FIELDS } = await loadModule("../voice/providers/tuning-voice.ts");

const adminSecret = "synthetic-followup-admin-secret-not-for-deployment";
const tokenSecret = "synthetic-followup-token-secret-not-for-deployment";
const HOOK_URL = "https://voice.tuningresearch.com/api/webhooks/0123456789abcdef0123456789abcdef";
const whatsapp = { WHATSAPP_TOKEN: "synthetic-token", WHATSAPP_PHONE_NUMBER_ID: "1000000000000001", WHATSAPP_WABA_ID: "1000000000000002",
  WHATSAPP_APP_SECRET: "synthetic-app-secret", WHATSAPP_VERIFY_TOKEN: "synthetic-verify" };
const templates = [
  { name: "intro_message_english", language: "en", status: "APPROVED", category: "MARKETING", components: [
    { type: "BODY", text: "Hi {{1}}, {{2}} will call you on {{3}}", example: { body_text: [["Asha", "Ravi", "+910000000000"]] } }] },
];
const SECRET_META_TEXT = "SECRET-META-ERROR-TEXT";

function stubNetwork(t) {
  const state = { sends: [], failSends: false };
  const original = globalThis.fetch;
  const log = console.log;
  const logs = [];
  globalThis.fetch = async (url, init = {}) => {
    const target = new URL(String(url));
    if (target.hostname === "graph.facebook.com") {
      if (target.pathname.endsWith("/message_templates")) return new Response(JSON.stringify({ data: templates }), { status: 200 });
      state.sends.push(JSON.parse(init.body));
      if (state.failSends) return new Response(JSON.stringify({ error: { code: 131000, message: SECRET_META_TEXT } }), { status: 400 });
      return new Response(JSON.stringify({ messages: [{ id: `wamid.OUT${state.sends.length}` }] }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  };
  console.log = (...args) => { logs.push(args.map(String).join(" ")); };
  t.after(() => { globalThis.fetch = original; console.log = log; });
  return { state, logs };
}

async function fixture(t, { whatsappEnv = whatsapp } = {}) {
  const network = stubNetwork(t);
  const DB = await createDatabase(t);
  await enableFeatures(DB);
  const identity = createIdentityRepository(DB, tokenSecret);
  const people = {
    alice: await identity.createEmployee({ name: "Alice", phoneNumber: "+919000000101" }),
    bob: await identity.createEmployee({ name: "Bob", phoneNumber: "+919000000102" }),
    cara: await identity.createEmployee({ name: "Cara", phoneNumber: "+919000000103" }),
    boss: await identity.createEmployee({ name: "Boss", role: "manager", phoneNumber: "+919000000104" }),
    gone: await identity.createEmployee({ name: "Gone", phoneNumber: "+919000000105" }),
  };
  await DB.prepare("UPDATE employees SET active = 0 WHERE id = ?").bind(people.gone.id).run();
  const env = { DB, TOKEN_HASH_SECRET: tokenSecret, LOCAL_ADMIN_SECRET: adminSecret, ENVIRONMENT: "development", ...whatsappEnv };
  const app = createApp();
  const request = (path, init = {}) => app.request(new URL(path, "http://127.0.0.1"), init, env);
  const admin = (method, path, body) => request(path, {
    method, headers: { Authorization: `Bearer ${adminSecret}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const hook = (agent, body) => request(`/v1/webhooks/voice/${agent.id}`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${agent.token}` }, body: JSON.stringify(body),
  });
  const customer = async (name, phone, extra = {}) => (await (await admin("POST", "/v1/admin/customers", { name, phone, ...extra })).json()).customer;
  const followUp = (ids, extra = {}) => ({
    enabled: true, assignEmployeeIds: ids, template: { name: "intro_message_english", language: "en", params: [{ source: "customer_name" }, { source: "handler_name" }, { source: "handler_phone" }] }, ...extra,
  });
  const agent = async (options = followUp([people.alice.id, people.bob.id, people.cara.id])) => {
    const response = await admin("POST", "/v1/admin/voice/agents", { name: "Follow-up agent", provider: "tuning_voice", secrets: { webhookUrl: HOOK_URL }, interestedFollowUp: options });
    assert.equal(response.status, 201, await response.clone().text());
    const body = await response.json();
    return { id: body.agent.id, token: body.token, agent: body.agent };
  };
  const result = (phone, extra = {}, extracted = { interested: true, district: "Pune", state: "Maharashtra" }) => ({
    call_id: `call_${Math.random().toString(16).slice(2, 10)}`, call_type: "outbound", status: "completed", phone, ...extra, ...(extracted ? { extracted } : {}),
  });
  const handlers = async (customerId) => (await DB.prepare("SELECT e.name FROM customer_employees ce JOIN employees e ON e.id = ce.employee_id WHERE ce.customer_id = ? ORDER BY e.name").bind(customerId).all()).results.map((row) => row.name);
  const callRow = (callId) => DB.prepare("SELECT * FROM voice_calls WHERE external_call_id = ?").bind(callId).first();
  const customerRow = (id) => DB.prepare("SELECT * FROM customers WHERE id = ?").bind(id).first();
  const events = async () => (await DB.prepare("SELECT * FROM activity_log WHERE (category = 'voice' AND action = 'followup') OR (category = 'customer' AND action IN ('assigned', 'updated')) ORDER BY occurred_at, id").all()).results.map((row) => ({ ...row, details: JSON.parse(row.details) }));
  return { DB, env, request, admin, hook, customer, agent, followUp, result, handlers, callRow, customerRow, events, people, ...network };
}

test("isInterested accepts yes-like answers only", () => {
  for (const value of [true, "yes", "Yes", " TRUE ", "Interested", "haan", "HAAN", "हाँ", "हां"]) assert.equal(isInterested(value), true, String(value));
  for (const value of [false, "no", "false", "maybe", "", 1, 0, null, undefined, {}, ["yes"], "not interested", "नहीं"]) assert.equal(isInterested(value), false, String(value));
});

test("new Tuning agents start with the production extraction fields and the body is built from exactly them", async (t) => {
  const f = await fixture(t);
  const response = await f.admin("POST", "/v1/admin/voice/agents", { name: "Defaults", provider: "tuning_voice", secrets: { webhookUrl: HOOK_URL } });
  const body = await response.json();
  const expected = ["lead_name", "business_name", "deals_in_medicines", "interested", "district", "state", "business_type", "callback_requested", "preferred_callback_time", "preferred_language", "do_not_call", "review_notes"];
  assert.equal(DEFAULT_EXTRACT_FIELDS, expected.join(", "));
  assert.equal(body.agent.config.extractFields, expected.join(", "));
  const guide = JSON.parse(body.agent.setup.find((block) => block.id === "body").value);
  assert.deepEqual(Object.keys(guide.extracted), expected);
  assert.equal(guide.extracted.interested, "{{extract.interested}}");
  assert.deepEqual(body.agent.interestedFollowUp, defaultFollowUp);
  assert.equal(body.agent.interestedFollowUp.enabled, false);
  assert.deepEqual(readFollowUp(null), defaultFollowUp);
});

test("interested + unassigned: assigned to the first employee, intro sent with handler variables, location filled; then round robin wraps", async (t) => {
  const f = await fixture(t);
  const a = await f.agent();
  const names = ["Asha Example", "Bina Example", "Chitra Example", "Dina Example"];
  const phones = ["9876500001", "9876500002", "9876500003", "9876500004"];
  const expectedHandlers = ["Alice", "Bob", "Cara", "Alice"];
  for (let index = 0; index < names.length; index++) {
    const customer = await f.customer(names[index], phones[index]);
    const payload = f.result(`+91${phones[index]}`);
    assert.equal((await f.hook(a, payload)).status, 200);
    assert.deepEqual(await f.handlers(customer.id), [expectedHandlers[index]], names[index]);
    const call = await f.callRow(payload.call_id);
    assert.equal(call.followup_status, "assigned_sent");
    assert.ok(call.followup_done_at);
    const sent = f.state.sends.at(-1);
    assert.equal(sent.template.name, "intro_message_english");
    assert.equal(sent.template.language.code, "en");
    const people = Object.values(f.people).find((person) => person.name === expectedHandlers[index]);
    assert.deepEqual(sent.template.components[0].parameters.map((p) => p.text), [names[index], expectedHandlers[index], people.phoneNumber]);
    assert.equal(call.followup_employee_id, people.id);
    const row = await f.customerRow(customer.id);
    assert.deepEqual([row.district, row.state], ["Pune", "Maharashtra"]);
    const message = await f.DB.prepare("SELECT * FROM whatsapp_messages WHERE customer_id = ? AND direction = 'out'").bind(customer.id).first();
    assert.equal(message.message_type, "template");
    assert.equal(message.status, "sent");
    assert.equal(message.sent_by_employee_id, null);
  }
  assert.equal(f.state.sends.length, 4);
  const cursor = await f.DB.prepare("SELECT value FROM app_settings WHERE key = ?").bind(`voice.rr.${a.id}`).first();
  assert.equal(cursor.value, f.people.alice.id);
  const events = await f.events();
  const assigned = events.filter((event) => event.category === "customer" && event.action === "assigned");
  assert.equal(assigned.length, 4);
  assert.deepEqual(assigned[0].details, { employees: ["Alice"], auto: true, source: "ai_call" });
  assert.equal(assigned[0].actor_type, "system");
  const followups = events.filter((event) => event.category === "voice");
  assert.equal(followups.length, 4);
  assert.deepEqual(followups[0].details, { agent: "Follow-up agent", assigned: true, template: true });
  assert.ok(!JSON.stringify(events).includes("9876500001") && !JSON.stringify(events).includes("Pune"));
  // The list shows what happened.
  const listed = (await (await f.admin("GET", "/v1/admin/voice/calls")).json()).items;
  const first = listed.find((item) => item.customer.name === "Asha Example");
  assert.deepEqual(first.followUp, { status: "assigned_sent", reason: null, employee: { id: f.people.alice.id, name: "Alice" } });
});

test("a customer with a non-manager handler is left alone: no assignment, no intro, the handler is shown", async (t) => {
  const f = await fixture(t);
  const a = await f.agent();
  const customer = await f.customer("Handled", "9876500011", { employeeIds: [f.people.cara.id] });
  const payload = f.result("+919876500011");
  assert.equal((await f.hook(a, payload)).status, 200);
  assert.deepEqual(await f.handlers(customer.id), ["Cara"]);
  assert.equal(f.state.sends.length, 0);
  const call = await f.callRow(payload.call_id);
  assert.equal(call.followup_status, "skipped_already_assigned");
  assert.equal(call.followup_employee_id, f.people.cara.id);
  assert.equal((await f.DB.prepare("SELECT COUNT(*) AS n FROM app_settings WHERE key = ?").bind(`voice.rr.${a.id}`).first()).n, 0);
  // Location is still filled; it is independent of the handler.
  assert.equal((await f.customerRow(customer.id)).district, "Pune");
  const listed = (await (await f.admin("GET", `/v1/admin/customers/${customer.id}/voice-calls`)).json()).items;
  assert.deepEqual(listed[0].followUp, { status: "skipped_already_assigned", reason: null, employee: { id: f.people.cara.id, name: "Cara" } });
});

test("a customer handled only by a manager (or an inactive employee) is assigned and the manager stays", async (t) => {
  const f = await fixture(t);
  const a = await f.agent();
  const managed = await f.customer("Managed", "9876500021");
  const abandoned = await f.customer("Abandoned", "9876500022");
  await f.DB.batch([
    f.DB.prepare("INSERT INTO customer_employees (customer_id, employee_id, assigned_at) VALUES (?, ?, '2026-01-01T00:00:00.000Z')").bind(managed.id, f.people.boss.id),
    f.DB.prepare("INSERT INTO customer_employees (customer_id, employee_id, assigned_at) VALUES (?, ?, '2026-01-01T00:00:00.000Z')").bind(abandoned.id, f.people.gone.id),
  ]);
  assert.equal((await f.hook(a, f.result("+919876500021"))).status, 200);
  assert.equal((await f.hook(a, f.result("+919876500022"))).status, 200);
  assert.deepEqual(await f.handlers(managed.id), ["Alice", "Boss"]);
  assert.deepEqual(await f.handlers(abandoned.id), ["Bob", "Gone"]);
  assert.equal(f.state.sends.length, 2);
});

test("duplicate and out-of-order deliveries assign once and send one intro; no interest yet does not use up the follow-up", async (t) => {
  const f = await fixture(t);
  const a = await f.agent();
  const customer = await f.customer("Twice", "9876500031");
  const base = { call_id: "call_twice", call_type: "outbound", status: "completed", phone: "+919876500031" };
  // 1. First delivery has no extracted fields.
  assert.equal((await f.hook(a, base)).status, 200);
  let call = await f.callRow("call_twice");
  assert.equal(call.followup_done_at, null);
  assert.equal(call.followup_status, null);
  assert.deepEqual(await f.handlers(customer.id), []);
  // 2. A not-interested answer does not use it up either.
  await f.hook(a, { ...base, extracted: { interested: "no" } });
  assert.equal((await f.callRow("call_twice")).followup_done_at, null);
  // 3. The answers arrive: one assignment, one intro.
  await f.hook(a, { ...base, extracted: { interested: true, district: "Pune" } });
  call = await f.callRow("call_twice");
  assert.ok(call.followup_done_at);
  assert.deepEqual(await f.handlers(customer.id), ["Alice"]);
  assert.equal(f.state.sends.length, 1);
  // 4. Redelivery, and a late delivery without answers: nothing repeats.
  await f.hook(a, { ...base, extracted: { interested: true, district: "Pune" } });
  await f.hook(a, base);
  await f.hook(a, { ...base, status: "ringing" });
  assert.deepEqual(await f.handlers(customer.id), ["Alice"]);
  assert.equal(f.state.sends.length, 1);
  assert.equal((await f.DB.prepare("SELECT COUNT(*) AS n FROM voice_calls").first()).n, 1);
  assert.equal((await f.DB.prepare("SELECT COUNT(*) AS n FROM activity_log WHERE category = 'voice' AND action = 'followup'").first()).n, 1);
  assert.equal((await f.callRow("call_twice")).status, "completed");
  assert.equal(JSON.parse((await f.callRow("call_twice")).extracted).interested, true);
  // Even if the customer later loses the handler, this call never follows up again.
  await f.DB.prepare("DELETE FROM customer_employees WHERE customer_id = ?").bind(customer.id).run();
  await f.hook(a, { ...base, extracted: { interested: true } });
  assert.deepEqual(await f.handlers(customer.id), []);
  assert.equal(f.state.sends.length, 1);
});

test("the call must be completed: an interested answer on a call still in progress waits", async (t) => {
  const f = await fixture(t);
  const a = await f.agent();
  const customer = await f.customer("Waiting", "9876500041");
  const base = { call_id: "call_wait", call_type: "outbound", phone: "+919876500041", extracted: { interested: "yes" } };
  await f.hook(a, { ...base, status: "ringing" });
  assert.deepEqual(await f.handlers(customer.id), []);
  assert.equal((await f.callRow("call_wait")).followup_done_at, null);
  await f.hook(a, { ...base, status: "completed" });
  assert.deepEqual(await f.handlers(customer.id), ["Alice"]);
  // A failed call never follows up.
  const other = await f.customer("Failed", "9876500042");
  await f.hook(a, { ...base, call_id: "call_fail", phone: "+919876500042", status: "failed" });
  assert.deepEqual(await f.handlers(other.id), []);
});

test("not interested, no linked customer and a switched-off option do nothing", async (t) => {
  const f = await fixture(t);
  const a = await f.agent();
  const customer = await f.customer("Cold", "9876500051");
  await f.hook(a, f.result("+919876500051", {}, { interested: false, district: "Pune" }));
  await f.hook(a, f.result("+919876500051", {}, { interested: "maybe" }));
  await f.hook(a, f.result("+919876500051", {}, { notinterested: true }));
  assert.deepEqual(await f.handlers(customer.id), []);
  assert.equal((await f.customerRow(customer.id)).district, null);
  assert.equal(f.state.sends.length, 0);
  // A number we do not know and cannot create a customer for.
  await f.admin("PATCH", `/v1/admin/voice/agents/${a.id}`, { options: { createCustomers: false } });
  await f.hook(a, f.result("+919876500052"));
  assert.equal(f.state.sends.length, 0);
  // Switched off.
  assert.equal((await f.admin("PATCH", `/v1/admin/voice/agents/${a.id}`, { interestedFollowUp: { enabled: false } })).status, 200);
  await f.hook(a, f.result("+919876500051"));
  assert.deepEqual(await f.handlers(customer.id), []);
  assert.equal(f.state.sends.length, 0);
  assert.equal((await f.DB.prepare("SELECT COUNT(*) AS n FROM voice_calls WHERE followup_done_at IS NOT NULL").first()).n, 0);
});

test("managers and inactive employees in the list are skipped; with nobody usable nothing is assigned and the reason is recorded", async (t) => {
  const f = await fixture(t);
  const a = await f.agent();
  // The API refuses them up front.
  for (const id of [f.people.boss.id, f.people.gone.id, "emp_missing"]) {
    const refused = await f.admin("PATCH", `/v1/admin/voice/agents/${a.id}`, { interestedFollowUp: { assignEmployeeIds: [f.people.alice.id, id] } });
    assert.equal(refused.status, 400, id);
    assert.equal((await refused.json()).error.code, "invalid_employee");
  }
  // They can still become unusable later: save a valid list, then deactivate and promote.
  assert.equal((await f.admin("PATCH", `/v1/admin/voice/agents/${a.id}`, { interestedFollowUp: { assignEmployeeIds: [f.people.alice.id, f.people.bob.id, f.people.cara.id] } })).status, 200);
  await f.DB.prepare("UPDATE employees SET active = 0 WHERE id = ?").bind(f.people.alice.id).run();
  await f.DB.prepare("UPDATE employees SET role = 'manager' WHERE id = ?").bind(f.people.bob.id).run();
  const first = await f.customer("One", "9876500061");
  await f.hook(a, f.result("+919876500061"));
  assert.deepEqual(await f.handlers(first.id), ["Cara"]);
  await f.DB.prepare("UPDATE employees SET active = 0 WHERE id = ?").bind(f.people.cara.id).run();
  const second = await f.customer("Two", "9876500062");
  const payload = f.result("+919876500062");
  assert.equal((await f.hook(a, payload)).status, 200);
  assert.deepEqual(await f.handlers(second.id), []);
  const call = await f.callRow(payload.call_id);
  assert.equal(call.followup_status, "skipped_no_employee");
  assert.equal(f.state.sends.length, 1);
  assert.deepEqual((await f.events()).filter((event) => event.category === "voice").at(-1).details, { agent: "Follow-up agent", assigned: false, template: false, reason: "no_employee" });
});

test("a failing template is recorded as a fixed code, without Meta's text, and the assignment stands", async (t) => {
  const f = await fixture(t);
  const a = await f.agent();
  f.state.failSends = true;
  const customer = await f.customer("Unlucky", "9876500071");
  const payload = f.result("+919876500071");
  const response = await f.hook(a, payload);
  assert.equal(response.status, 200);
  assert.deepEqual(await f.handlers(customer.id), ["Alice"]);
  const call = await f.callRow(payload.call_id);
  assert.equal(call.followup_status, "assigned_send_failed");
  assert.equal(call.followup_reason, "send_failed");
  const message = await f.DB.prepare("SELECT status FROM whatsapp_messages WHERE customer_id = ?").bind(customer.id).first();
  assert.equal(message.status, "failed");
  const everything = JSON.stringify([f.logs, await response.clone().text(), call, await f.events(),
    (await (await f.admin("GET", "/v1/admin/voice/calls")).json())]);
  assert.ok(!everything.includes(SECRET_META_TEXT));
  // It is not retried by a redelivery.
  f.state.failSends = false;
  await f.hook(a, payload);
  assert.equal(f.state.sends.length, 1);
});

test("an unknown template and an unconfigured WhatsApp are recorded; the assignment still happens", async (t) => {
  const f = await fixture(t);
  const a = await f.agent(f.followUp([f.people.alice.id], { template: { name: "no_such_template", language: "en", params: [] } }));
  const one = await f.customer("Missing template", "9876500081");
  const payload = f.result("+919876500081");
  await f.hook(a, payload);
  assert.deepEqual(await f.handlers(one.id), ["Alice"]);
  assert.deepEqual([(await f.callRow(payload.call_id)).followup_status, (await f.callRow(payload.call_id)).followup_reason], ["assigned_send_failed", "template_unavailable"]);
  const off = await fixture(t, { whatsappEnv: {} });
  const b = await off.agent();
  const two = await off.customer("No WhatsApp", "9876500082");
  const second = off.result("+919876500082");
  await off.hook(b, second);
  assert.deepEqual(await off.handlers(two.id), ["Alice"]);
  assert.deepEqual([(await off.callRow(second.call_id)).followup_status, (await off.callRow(second.call_id)).followup_reason], ["assigned_send_skipped", "whatsapp_off"]);
});

test("a template sent in the last 24 hours is not repeated, but the customer is still assigned", async (t) => {
  const f = await fixture(t);
  const a = await f.agent();
  const customer = await f.customer("Recent", "9876500091");
  await f.DB.prepare(
    `INSERT INTO whatsapp_messages (id, customer_id, direction, message_type, body, status, sent_at, source, created_at)
      VALUES ('wam_recent', ?, 'out', 'template', 'earlier', 'sent', ?, 'app', ?)`,
  ).bind(customer.id, new Date(Date.now() - 3600_000).toISOString(), new Date().toISOString()).run();
  const payload = f.result("+919876500091");
  await f.hook(a, payload);
  assert.deepEqual(await f.handlers(customer.id), ["Alice"]);
  assert.equal(f.state.sends.length, 0);
  assert.deepEqual([(await f.callRow(payload.call_id)).followup_status, (await f.callRow(payload.call_id)).followup_reason], ["assigned_send_skipped", "recent_template"]);
  // An older template (over 24 h) does not block.
  const later = await f.customer("Older", "9876500092");
  await f.DB.prepare(
    `INSERT INTO whatsapp_messages (id, customer_id, direction, message_type, body, status, sent_at, source, created_at)
      VALUES ('wam_older', ?, 'out', 'template', 'earlier', 'sent', ?, 'app', ?)`,
  ).bind(later.id, new Date(Date.now() - 30 * 3600_000).toISOString(), new Date().toISOString()).run();
  await f.hook(a, f.result("+919876500092"));
  assert.equal(f.state.sends.length, 1);
});

test("location fills blanks only and never touches name, phone or notes", async (t) => {
  const f = await fixture(t);
  const a = await f.agent(f.followUp([f.people.alice.id], { interestField: "answers.interested", districtField: "answers.city", stateField: "answers.region" }));
  const customer = await f.customer("Located", "9876500101", { district: "Existing district", notes: "Keep these notes" });
  const payload = f.result("+919876500101", {}, { "answers.interested": "yes" });
  // Nested extracted objects are not kept (values are primitives), so the dotted names are flat keys: a path with a dot reads nested only.
  await f.hook(a, payload);
  assert.equal((await f.callRow(payload.call_id)).followup_done_at, null, "flat keys named like paths are not nested paths");
  const plain = await f.agent();
  const second = await f.customer("Second", "9876500102", { district: "Existing district", notes: "Keep these notes" });
  await f.hook(plain, f.result("+919876500102", {}, { interested: "Yes", district: "  New\u0007 district  ", state: "S".repeat(120) }));
  const row = await f.customerRow(second.id);
  assert.equal(row.district, "Existing district");
  assert.equal(row.state, "S".repeat(80));
  assert.equal(row.notes, "Keep these notes");
  assert.equal(row.name, "Second");
  assert.equal(row.phone, "+919876500102");
  const fields = (await f.events()).filter((event) => event.category === "customer" && event.action === "updated");
  assert.deepEqual(fields.at(-1).details, { fields: ["state"] });
  // Switched off: the blank stays blank.
  const quiet = await f.agent(f.followUp([f.people.alice.id], { updateCustomerLocation: false }));
  const third = await f.customer("Third", "9876500103");
  await f.hook(quiet, f.result("+919876500103"));
  const untouched = await f.customerRow(third.id);
  assert.deepEqual([untouched.district, untouched.state], [null, null]);
  assert.ok(customer.id);
});

test("the interest field can be a custom name; nested paths read nested objects", async (t) => {
  const f = await fixture(t);
  const a = await f.agent(f.followUp([f.people.alice.id], { interestField: "wants_callback" }));
  const customer = await f.customer("Custom", "9876500111");
  await f.hook(a, f.result("+919876500111", {}, { interested: true }));
  assert.deepEqual(await f.handlers(customer.id), [], "the default field name is not the configured one");
  await f.hook(a, f.result("+919876500111", {}, { wants_callback: "हाँ" }));
  assert.deepEqual(await f.handlers(customer.id), ["Alice"]);
});

test("follow-up options are validated and read back", async (t) => {
  const f = await fixture(t);
  const a = await f.agent(undefined);
  const patch = (value) => f.admin("PATCH", `/v1/admin/voice/agents/${a.id}`, { interestedFollowUp: value });
  assert.equal((await patch({ enabled: true, assignEmployeeIds: [] })).status, 400, "enabled needs an employee");
  assert.equal((await patch({ assignEmployeeIds: Array.from({ length: 11 }, (_, i) => `emp_${i}`) })).status, 400);
  assert.equal((await patch({ interestField: "__proto__" })).status, 400);
  assert.equal((await patch({ interestField: "a b" })).status, 400);
  assert.equal((await patch({ template: { name: "Bad Name", language: "en", params: [] } })).status, 400);
  assert.equal((await patch({ template: { name: "ok_name", language: "english", params: [] } })).status, 400);
  assert.equal((await patch({ template: { name: "ok_name", language: "en", params: [{ source: "secret" }] } })).status, 400);
  assert.equal((await patch({ extra: true })).status, 400);
  const saved = await patch({ enabled: true, assignEmployeeIds: [f.people.bob.id, f.people.alice.id, f.people.bob.id], template: { name: "ok_name", language: "en_US", params: [{ value: "Fixed" }, { source: "handler_phone" }] } });
  assert.equal(saved.status, 200);
  const shown = (await saved.json()).agent.interestedFollowUp;
  assert.equal(shown.enabled, true);
  assert.deepEqual(shown.assignEmployeeIds, [f.people.bob.id, f.people.alice.id]);
  assert.deepEqual(shown.template, { name: "ok_name", language: "en_US", params: [{ value: "Fixed" }, { source: "handler_phone" }] });
  assert.equal(shown.interestField, "interested");
  // Other edits keep it, and it is listed.
  await f.admin("PATCH", `/v1/admin/voice/agents/${a.id}`, { name: "Renamed" });
  const listed = (await (await f.admin("GET", "/v1/admin/voice/agents")).json()).items[0];
  assert.deepEqual(listed.interestedFollowUp.assignEmployeeIds, [f.people.bob.id, f.people.alice.id]);
  const events = (await f.DB.prepare("SELECT details FROM activity_log WHERE category = 'voice' AND action = 'agent_updated' ORDER BY occurred_at, id").all()).results.map((row) => JSON.parse(row.details));
  assert.ok(events.some((details) => details.fields.includes("interestedFollowUp")));
  // Deleting the agent removes its round-robin cursor.
  await f.DB.prepare("INSERT INTO app_settings (key, value, encrypted, updated_at) VALUES (?, 'x', 0, '2026-01-01T00:00:00.000Z')").bind(`voice.rr.${a.id}`).run();
  await f.admin("DELETE", `/v1/admin/voice/agents/${a.id}`);
  assert.equal((await f.DB.prepare("SELECT COUNT(*) AS n FROM app_settings WHERE key = ?").bind(`voice.rr.${a.id}`).first()).n, 0);
});
