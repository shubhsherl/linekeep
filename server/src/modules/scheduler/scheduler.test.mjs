import assert from "node:assert/strict";
import test from "node:test";

import { Miniflare } from "miniflare";

import { createDatabase, enableFeatures, loadModule } from "../../data/test-support.mjs";

const { createApp } = await loadModule("../app.ts");
const { createSchedulerRepository } = await loadModule("./scheduler.ts");
const { processDueScheduledActions } = await loadModule("../modules/scheduler/index.ts");

const adminSecret = "synthetic-scheduler-admin-secret-not-for-deployment";
const tokenSecret = "synthetic-scheduler-token-secret-not-for-deployment";
const HOOK_URL = "https://voice.tuningresearch.com/api/webhooks/0123456789abcdef0123456789abcdef";
const whatsapp = {
  WHATSAPP_TOKEN: "synthetic-token", WHATSAPP_PHONE_NUMBER_ID: "1000000000000001", WHATSAPP_WABA_ID: "1000000000000002",
  WHATSAPP_APP_SECRET: "synthetic-app-secret", WHATSAPP_VERIFY_TOKEN: "synthetic-verify",
};
const templates = [
  { name: "intro_message_english", language: "en", status: "APPROVED", category: "MARKETING",
    components: [{ type: "BODY", text: "Hi {{1}}", example: { body_text: [["Asha"]] } }] },
];

/** Plays WhatsApp Graph and the Tuning Voice vendor: records every request and answers from `state.answer`. */
function stubNetwork(t) {
  const state = {
    sends: [], vendorCalls: [],
    answer: () => new Response(JSON.stringify({ accepted: 1, duplicate: 0, mode: "live", runs: ["run_1"] }), { status: 202 }),
  };
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const target = new URL(String(url));
    if (target.hostname === "graph.facebook.com") {
      if (target.pathname.endsWith("/message_templates")) return new Response(JSON.stringify({ data: templates }), { status: 200 });
      state.sends.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ messages: [{ id: `wamid.OUT${state.sends.length}` }] }), { status: 200 });
    }
    if (target.hostname === "voice.tuningresearch.com") {
      state.vendorCalls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null });
      return state.answer();
    }
    return new Response("{}", { status: 404 });
  };
  t.after(() => { globalThis.fetch = original; });
  return { state };
}

async function fixture(t) {
  const network = stubNetwork(t);
  const DB = await createDatabase(t);
  await enableFeatures(DB);
  const runtime = new Miniflare({
    workers: [{ config: {
      name: "scheduler-tests", compatibilityDate: "2026-09-24",
      manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: "export default { fetch() { return new Response(null, { status: 404 }); } }" } } },
      env: { RECORDINGS: { type: "r2", name: "scheduler-test-bucket" } },
    } }],
  });
  t.after(() => runtime.dispose());
  const RECORDINGS = await runtime.getR2Bucket("RECORDINGS");
  const env = { DB, RECORDINGS, TOKEN_HASH_SECRET: tokenSecret, LOCAL_ADMIN_SECRET: adminSecret, ENVIRONMENT: "development", ...whatsapp };
  const app = createApp();
  const request = (path, init = {}) => app.request(new URL(path, "http://127.0.0.1"), init, env);
  const admin = (method, path, body) => request(path, {
    method, headers: { Authorization: `Bearer ${adminSecret}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const employee = async (name) => (await (await admin("POST", "/v1/admin/employees", { name })).json()).employee;
  const customer = async (name, phone, extra = {}) => (await (await admin("POST", "/v1/admin/customers", { name, phone, ...extra })).json()).customer;
  const tuningAgent = async (extra = {}) => {
    const response = await admin("POST", "/v1/admin/voice/agents", { name: "Sales caller", provider: "tuning_voice", secrets: { webhookUrl: HOOK_URL }, ...extra });
    assert.equal(response.status, 201, await response.clone().text());
    return (await response.json()).agent;
  };
  const create = (body) => admin("POST", "/v1/admin/scheduler/actions", body);
  const list = (query = "") => admin("GET", `/v1/admin/scheduler/actions${query}`);
  const cancel = (id) => admin("POST", `/v1/admin/scheduler/actions/${id}/cancel`);
  const rows = async (where = "1=1", ...binds) => (await DB.prepare(`SELECT * FROM scheduled_actions WHERE ${where} ORDER BY run_at, id`).bind(...binds).all()).results;
  const notifications = async (employeeId) => (await DB.prepare("SELECT * FROM notifications WHERE employee_id = ? ORDER BY created_at, id").bind(employeeId).all()).results;
  const messages = async () => (await DB.prepare("SELECT * FROM whatsapp_messages ORDER BY sent_at").all()).results;
  const past = (secondsAgo = 1) => new Date(Date.now() - secondsAgo * 1000).toISOString();
  const future = (secondsAhead = 3600) => new Date(Date.now() + secondsAhead * 1000).toISOString();
  return { DB, env, request, admin, employee, customer, tuningAgent, create, list, cancel, rows, notifications, messages, past, future, ...network };
}

test("create: all three action types, a multi-customer skip, and input validation", async (t) => {
  const f = await fixture(t);
  const alice = await f.employee("Alice");
  const c1 = await f.customer("Asha", "9876500001", { employeeIds: [alice.id] });
  const c2 = await f.customer("Ravi", "9876500002", { employeeIds: [alice.id] });
  const agent = await f.tuningAgent();

  const wa = await (await f.create({
    customerIds: [c1.id, c2.id, "cus_missing"], actionType: "whatsapp_template", runAt: f.future(),
    payload: { template: { name: "intro_message_english", language: "en", params: ["Asha"] } }, note: "reminder",
  })).json();
  assert.equal(wa.created, 2);
  assert.deepEqual(wa.skipped, [{ customerId: "cus_missing", reason: "customer_not_found" }]);

  const ai = await (await f.create({
    customerIds: [c1.id], actionType: "ai_call", runAt: f.future(), payload: { agentId: agent.id },
  })).json();
  assert.equal(ai.created, 1);

  const ne = await (await f.create({
    customerIds: [c1.id], actionType: "notify_employee", runAt: f.future(), payload: { note: "please follow up" },
  })).json();
  assert.equal(ne.created, 1);

  const badAgent = await f.create({ customerIds: [c1.id], actionType: "ai_call", runAt: f.future(), payload: { agentId: "vag_00000000-0000-4000-8000-000000000000" } });
  assert.equal(badAgent.status, 400);
  assert.equal((await badAgent.json()).error.code, "agent_not_found");

  const badLang = await f.create({ customerIds: [c1.id], actionType: "ai_call", runAt: f.future(), payload: { agentId: agent.id, language: "xx" } });
  assert.equal(badLang.status, 400);
  assert.equal((await badLang.json()).error.code, "invalid_language");

  const pastRunAt = await f.create({ customerIds: [c1.id], actionType: "notify_employee", runAt: f.past(), payload: {} });
  assert.equal(pastRunAt.status, 400);
});

test("list: status, actionType, customerId, from/to filters, and cursor pagination", async (t) => {
  const f = await fixture(t);
  const scheduler = createSchedulerRepository(f.DB);
  const alice = await f.employee("Alice");
  const c1 = await f.customer("Asha", "9876500001", { employeeIds: [alice.id] });
  const c2 = await f.customer("Ravi", "9876500002", { employeeIds: [alice.id] });
  const at = (hoursFromNow) => new Date(Date.now() + hoursFromNow * 3_600_000).toISOString();
  const [first] = await scheduler.insertMany([c1.id], { actionType: "notify_employee", runAt: at(1), payload: { note: "a" }, note: undefined }, null);
  const [second] = await scheduler.insertMany([c2.id], { actionType: "whatsapp_template", runAt: at(2), payload: { template: { name: "t", language: "en", params: [] } }, note: undefined }, null);
  const [third] = await scheduler.insertMany([c1.id], { actionType: "notify_employee", runAt: at(3), payload: { note: "c" }, note: undefined }, null);
  await f.DB.prepare("UPDATE scheduled_actions SET status = 'done' WHERE id = ?").bind(second).run();

  assert.equal((await (await f.list("?status=pending")).json()).items.length, 2);

  const byType = await (await f.list("?actionType=whatsapp_template")).json();
  assert.deepEqual(byType.items.map((item) => item.id), [second]);

  assert.equal((await (await f.list(`?customerId=${c1.id}`)).json()).items.length, 2);

  const byRange = await (await f.list(`?from=${encodeURIComponent(at(1.5))}&to=${encodeURIComponent(at(3.5))}`)).json();
  assert.deepEqual(byRange.items.map((item) => item.id).sort(), [second, third].sort());

  const page1 = await (await f.list("?limit=1")).json();
  assert.equal(page1.items.length, 1);
  assert.ok(page1.nextCursor);
  const page2 = await (await f.list(`?limit=1&cursor=${encodeURIComponent(page1.nextCursor)}`)).json();
  assert.equal(page2.items.length, 1);
  assert.notEqual(page2.items[0].id, page1.items[0].id);
  const page3 = await (await f.list(`?limit=1&cursor=${encodeURIComponent(page2.nextCursor)}`)).json();
  assert.equal(page3.items.length, 1);
  assert.deepEqual([page1.items[0].id, page2.items[0].id, page3.items[0].id].sort(), [first, second, third].sort());
});

test("cancel: success, a 409 once it is no longer pending, and a 404 for an unknown id", async (t) => {
  const f = await fixture(t);
  const alice = await f.employee("Alice");
  const c1 = await f.customer("Asha", "9876500001", { employeeIds: [alice.id] });
  await f.create({ customerIds: [c1.id], actionType: "notify_employee", runAt: f.future(), payload: {} });
  const id = (await (await f.list(`?customerId=${c1.id}`)).json()).items[0].id;

  const ok = await f.cancel(id);
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).status, "canceled");

  const again = await f.cancel(id);
  assert.equal(again.status, 409);
  assert.equal((await again.json()).error.code, "INVALID_STATE");

  const missing = await f.cancel("sch_00000000-0000-0000-0000-000000000000");
  assert.equal(missing.status, 404);
});

test("processing: whatsapp_template sends the message and marks the row done", async (t) => {
  const f = await fixture(t);
  const scheduler = createSchedulerRepository(f.DB);
  const alice = await f.employee("Alice");
  const customer = await f.customer("Asha", "9876500001", { employeeIds: [alice.id] });
  const [id] = await scheduler.insertMany([customer.id], {
    actionType: "whatsapp_template", runAt: f.past(), payload: { template: { name: "intro_message_english", language: "en", params: ["Asha"] } }, note: undefined,
  }, null);

  await processDueScheduledActions(f.env);
  const [row] = await f.rows("id = ?", id);
  assert.equal(row.status, "done");
  assert.equal((await f.messages()).length, 1);
});

test("processing: ai_call places the vendor call and marks the row done", async (t) => {
  const f = await fixture(t);
  const scheduler = createSchedulerRepository(f.DB);
  const alice = await f.employee("Alice");
  const customer = await f.customer("Asha", "9876500001", { employeeIds: [alice.id] });
  const agent = await f.tuningAgent();
  const [id] = await scheduler.insertMany([customer.id], { actionType: "ai_call", runAt: f.past(), payload: { agentId: agent.id }, note: undefined }, null);

  await processDueScheduledActions(f.env);
  const [row] = await f.rows("id = ?", id);
  assert.equal(row.status, "done");
  assert.equal(f.state.vendorCalls.length, 1);
});

test("processing: notify_employee notifies the current handler and marks the row done", async (t) => {
  const f = await fixture(t);
  const scheduler = createSchedulerRepository(f.DB);
  const alice = await f.employee("Alice");
  const customer = await f.customer("Asha", "9876500001", { employeeIds: [alice.id] });
  const [id] = await scheduler.insertMany([customer.id], { actionType: "notify_employee", runAt: f.past(), payload: { note: "ping" }, note: undefined }, null);

  await processDueScheduledActions(f.env);
  const [row] = await f.rows("id = ?", id);
  assert.equal(row.status, "done");
  const notes = (await f.notifications(alice.id)).filter((row) => row.type === "followup");
  assert.equal(notes.length, 1);
  assert.equal(notes[0].type, "followup");
});

test("processing: a customer archived before the run fails the action with a fixed reason", async (t) => {
  const f = await fixture(t);
  const scheduler = createSchedulerRepository(f.DB);
  const alice = await f.employee("Alice");
  const customer = await f.customer("Asha", "9876500001", { employeeIds: [alice.id] });
  const [id] = await scheduler.insertMany([customer.id], { actionType: "notify_employee", runAt: f.past(), payload: {}, note: undefined }, null);
  assert.equal((await f.admin("DELETE", `/v1/admin/customers/${customer.id}`)).status, 200);

  await processDueScheduledActions(f.env);
  const [row] = await f.rows("id = ?", id);
  assert.equal(row.status, "failed");
  assert.equal(row.error_reason, "customer_not_found");
});

test("processing: a customer reassigned before the run notifies the new handler, not the one at scheduling time", async (t) => {
  const f = await fixture(t);
  const scheduler = createSchedulerRepository(f.DB);
  const alice = await f.employee("Alice");
  const bob = await f.employee("Bob");
  const customer = await f.customer("Asha", "9876500001", { employeeIds: [alice.id] });
  const [id] = await scheduler.insertMany([customer.id], { actionType: "notify_employee", runAt: f.past(), payload: {}, note: undefined }, null);
  assert.equal((await f.admin("PUT", `/v1/admin/customers/${customer.id}/employees`, { employeeIds: [bob.id] })).status, 200);

  await processDueScheduledActions(f.env);
  const [row] = await f.rows("id = ?", id);
  assert.equal(row.status, "done");
  assert.equal((await f.notifications(alice.id)).filter((row) => row.type === "followup").length, 0);
  assert.equal((await f.notifications(bob.id)).filter((row) => row.type === "followup").length, 1);
});

test("processing: a vendor rejection fails the action with a fixed reason and is never re-processed", async (t) => {
  const f = await fixture(t);
  const scheduler = createSchedulerRepository(f.DB);
  const alice = await f.employee("Alice");
  const customer = await f.customer("Asha", "9876500001", { employeeIds: [alice.id] });
  const agent = await f.tuningAgent();
  f.state.answer = () => new Response("SECRET vendor text", { status: 400 });
  const [id] = await scheduler.insertMany([customer.id], { actionType: "ai_call", runAt: f.past(), payload: { agentId: agent.id }, note: undefined }, null);

  await processDueScheduledActions(f.env);
  let [row] = await f.rows("id = ?", id);
  assert.equal(row.status, "failed");
  assert.equal(row.error_reason, "vendor_rejected");
  const callsAfterFirstTick = f.state.vendorCalls.length;

  await processDueScheduledActions(f.env);
  assert.equal(f.state.vendorCalls.length, callsAfterFirstTick);
  [row] = await f.rows("id = ?", id);
  assert.equal(row.status, "failed");
});

test("processing: DUE_BATCH_LIMIT caps one tick to 20 rows, oldest first", async (t) => {
  const f = await fixture(t);
  const scheduler = createSchedulerRepository(f.DB);
  const alice = await f.employee("Alice");
  const customer = await f.customer("Asha", "9876500001", { employeeIds: [alice.id] });
  const ids = [];
  for (let index = 0; index < 25; index++) {
    const runAt = new Date(Date.now() - (25 - index) * 1000).toISOString();
    const [id] = await scheduler.insertMany([customer.id], { actionType: "notify_employee", runAt, payload: {}, note: undefined }, null);
    ids.push(id);
  }

  await processDueScheduledActions(f.env);
  const done = await f.rows("status = 'done'");
  const pending = await f.rows("status = 'pending'");
  assert.equal(done.length, 20);
  assert.equal(pending.length, 5);
  assert.deepEqual(pending.map((row) => row.id).sort(), ids.slice(20).sort());
});
