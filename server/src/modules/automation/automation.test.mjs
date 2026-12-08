import assert from "node:assert/strict";
import test from "node:test";

import { createDatabase, enableFeatures, loadModule } from "../../data/test-support.mjs";

const { createApp } = await loadModule("../app.ts");
const { createAutomationRepository } = await loadModule("./automation.ts");
const { evaluateAutomationRules } = await loadModule("../modules/automation/index.ts");

const adminSecret = "synthetic-automation-admin-secret-not-for-deployment";
const tokenSecret = "synthetic-automation-token-secret-not-for-deployment";

async function fixture(t) {
  const DB = await createDatabase(t);
  await enableFeatures(DB);
  const env = { DB, TOKEN_HASH_SECRET: tokenSecret, LOCAL_ADMIN_SECRET: adminSecret, ENVIRONMENT: "development" };
  const app = createApp();
  const request = (path, init = {}) => app.request(new URL(path, "http://127.0.0.1"), init, env);
  const admin = (method, path, body) => request(path, {
    method, headers: { Authorization: `Bearer ${adminSecret}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const employee = async (name) => (await (await admin("POST", "/v1/admin/employees", { name })).json()).employee;
  const customer = async (name, phone, extra = {}) => (await (await admin("POST", "/v1/admin/customers", { name, phone, ...extra })).json()).customer;
  const createRule = (body) => admin("POST", "/v1/admin/automation/rules", body);
  const listRules = () => admin("GET", "/v1/admin/automation/rules");
  const patchRule = (id, body) => admin("PATCH", `/v1/admin/automation/rules/${id}`, body);
  const deleteRule = (id) => admin("DELETE", `/v1/admin/automation/rules/${id}`);
  const notifications = async (employeeId) => (await DB.prepare("SELECT * FROM notifications WHERE employee_id = ? ORDER BY created_at, id").bind(employeeId).all()).results;
  const ruleLog = async () => (await DB.prepare("SELECT * FROM automation_rule_log").all()).results;
  const insertInterestedCall = async ({ customerId, completedAt, interested = true }) => {
    const now = new Date().toISOString();
    const agentId = `vag_${crypto.randomUUID()}`;
    await DB.prepare(
      `INSERT INTO voice_agents (id, name, provider, token_hash, token_created_at, created_at, updated_at)
      VALUES (?, 'Agent', 'tuning_voice', ?, ?, ?, ?)`,
    ).bind(agentId, "0".repeat(64), now, now, now).run();
    await DB.prepare(
      `INSERT INTO voice_calls (id, agent_id, customer_id, direction, status, extracted, requested_at, updated_at, created_at)
      VALUES (?, ?, ?, 'placed', 'completed', ?, ?, ?, ?)`,
    ).bind(`vcl_${crypto.randomUUID()}`, agentId, customerId, JSON.stringify({ interested }), completedAt, completedAt, completedAt).run();
  };
  return { DB, env, request, admin, employee, customer, createRule, listRules, patchRule, deleteRule, notifications, ruleLog, insertInterestedCall };
}

test("rule CRUD: create, patch, delete, and a 404 for an unknown id", async (t) => {
  const f = await fixture(t);
  const created = await (await f.createRule({ name: "Nudge", ruleType: "interested_no_followup", params: { afterHours: 24 }, note: "x", cooldownHours: 48 })).json();
  assert.equal(created.rule.name, "Nudge");
  assert.equal(created.rule.enabled, true);
  assert.equal(created.rule.cooldownHours, 48);

  const patched = await (await f.patchRule(created.rule.id, { enabled: false, params: { afterHours: 12 } })).json();
  assert.equal(patched.rule.enabled, false);
  assert.deepEqual(patched.rule.params, { afterHours: 12 });

  const missing = await f.patchRule("aut_00000000-0000-0000-0000-000000000000", { enabled: true });
  assert.equal(missing.status, 404);

  const deleted = await f.deleteRule(created.rule.id);
  assert.equal(deleted.status, 200);
  assert.deepEqual((await (await f.listRules()).json()).items, []);
});

test("the 51st rule is refused with LIMIT_REACHED", async (t) => {
  const f = await fixture(t);
  const repository = createAutomationRepository(f.DB);
  for (let index = 0; index < 50; index++) {
    await repository.createRule({ name: `Rule ${index}`, ruleType: "interested_no_followup", params: { afterHours: 24 } });
  }
  const response = await f.createRule({ name: "One too many", ruleType: "interested_no_followup", params: { afterHours: 24 } });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, "LIMIT_REACHED");
  assert.equal((await (await f.listRules()).json()).items.length, 50);
});

test("an interested customer with no later contact gets exactly one follow-up push and one log row", async (t) => {
  const f = await fixture(t);
  const alice = await f.employee("Alice");
  const customer = await f.customer("Asha", "9876500001", { employeeIds: [alice.id] });
  await f.createRule({ name: "Nudge", ruleType: "interested_no_followup", params: { afterHours: 1 }, cooldownHours: 24 });
  await f.insertInterestedCall({ customerId: customer.id, completedAt: new Date(Date.now() - 2 * 3_600_000).toISOString() });

  await evaluateAutomationRules(f.env);
  const notes = (await f.notifications(alice.id)).filter((row) => row.type === "followup");
  assert.equal(notes.length, 1);
  assert.equal(notes[0].type, "followup");
  assert.equal((await f.ruleLog()).length, 1);
});

test("running again within the cooldown window does not re-fire", async (t) => {
  const f = await fixture(t);
  const alice = await f.employee("Alice");
  const customer = await f.customer("Asha", "9876500001", { employeeIds: [alice.id] });
  await f.createRule({ name: "Nudge", ruleType: "interested_no_followup", params: { afterHours: 1 }, cooldownHours: 24 });
  await f.insertInterestedCall({ customerId: customer.id, completedAt: new Date(Date.now() - 2 * 3_600_000).toISOString() });

  await evaluateAutomationRules(f.env);
  await evaluateAutomationRules(f.env);
  assert.equal((await f.notifications(alice.id)).filter((row) => row.type === "followup").length, 1);
  assert.equal((await f.ruleLog()).length, 1);
});

test("a disabled rule never fires", async (t) => {
  const f = await fixture(t);
  const alice = await f.employee("Alice");
  const customer = await f.customer("Asha", "9876500001", { employeeIds: [alice.id] });
  await f.createRule({ name: "Nudge", enabled: false, ruleType: "interested_no_followup", params: { afterHours: 1 } });
  await f.insertInterestedCall({ customerId: customer.id, completedAt: new Date(Date.now() - 2 * 3_600_000).toISOString() });

  await evaluateAutomationRules(f.env);
  assert.equal((await f.notifications(alice.id)).filter((row) => row.type === "followup").length, 0);
  assert.equal((await f.ruleLog()).length, 0);
});
