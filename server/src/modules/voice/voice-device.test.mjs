import assert from "node:assert/strict";
import test from "node:test";

import { Miniflare } from "miniflare";

import { createDatabase, enableFeatures, loadModule } from "../../data/test-support.mjs";

const { createApp } = await loadModule("../app.ts");
const { createIdentityRepository } = await loadModule("./identity.ts");

const adminSecret = "synthetic-voice-device-admin-secret-not-for-deployment";
const tokenSecret = "synthetic-voice-device-token-secret-not-for-deployment";
const HOOK_URL = "https://voice.tuningresearch.com/api/webhooks/synthetic-hook-token-0123456789";

/**
 * A manager (MA) with two reports (A1, A2), an unrelated employee (B1) and an outsider (O, no manager), each with
 * one customer, plus a shared customer (A1 and B1). One AI call per customer, so scope can be checked call by call.
 */
async function fixture(t) {
  const DB = await createDatabase(t);
  await enableFeatures(DB);
  const runtime = new Miniflare({
    workers: [{ config: {
      name: "voice-device-tests", compatibilityDate: "2026-09-24",
      manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: "export default { fetch() { return new Response(null, { status: 404 }); } }" } } },
      env: { RECORDINGS: { type: "r2", name: "voice-device-test-bucket" } },
    } }],
  });
  t.after(() => runtime.dispose());
  const RECORDINGS = await runtime.getR2Bucket("RECORDINGS");
  const env = { DB, RECORDINGS, TOKEN_HASH_SECRET: tokenSecret, LOCAL_ADMIN_SECRET: adminSecret, ENVIRONMENT: "development" };
  const app = createApp();
  const identity = createIdentityRepository(DB, tokenSecret);
  const request = (path, init = {}) => app.request(new URL(path, "http://127.0.0.1"), init, env);
  const admin = (method, path, body) => request(path, {
    method, headers: { Authorization: `Bearer ${adminSecret}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  const people = {};
  const hire = async (key, name, extra = {}) => {
    const response = await admin("POST", "/v1/admin/employees", { name, ...extra });
    assert.equal(response.status, 201, `${name}: ${await response.clone().text()}`);
    const employee = (await response.json()).employee;
    const enrolled = await identity.redeemInvitation(
      (await identity.createInvitation(employee.id, "2099-01-01T00:00:00Z")).invitationCode, { model: `Synthetic ${key}` });
    people[key] = { employee, id: employee.id, token: enrolled.deviceToken };
    return people[key];
  };
  await hire("MA", "Manager A", { role: "manager" });
  await hire("A1", "Alice A1", { managerId: people.MA.id });
  await hire("A2", "Anna A2", { managerId: people.MA.id });
  await hire("B1", "Bella B1");
  await hire("O", "Olive Outsider");

  const as = (key, method, path) => request(path, { method, headers: { Authorization: `Bearer ${people[key].token}` } });
  const get = (key, path) => as(key, "GET", path);
  const json = (response) => response.json();

  const customers = {};
  const customer = async (key, name, phone, owners) => {
    const response = await admin("POST", "/v1/admin/customers", { name, phone, employeeIds: owners.map((owner) => people[owner].id) });
    assert.equal(response.status, 201, await response.clone().text());
    customers[key] = (await response.json()).customer;
    return customers[key];
  };
  await customer("cA1", "Cust A1", "9800000001", ["A1"]);
  await customer("cA2", "Cust A2", "9800000002", ["A2"]);
  await customer("cB1", "Cust B1", "9800000005", ["B1"]);
  await customer("cShared", "Cust Shared", "9800000007", ["A1", "B1"]);

  const agentResponse = await admin("POST", "/v1/admin/voice/agents", { name: "Sales caller", provider: "tuning_voice", secrets: { webhookUrl: HOOK_URL } });
  assert.equal(agentResponse.status, 201, await agentResponse.clone().text());
  const agent = (await agentResponse.json()).agent;

  let sequence = 0;
  const calls = {};
  const call = async (key, customerKey, extra = {}) => {
    sequence += 1;
    const id = `vcl_${sequence.toString().padStart(8, "0")}-0000-0000-0000-000000000000`;
    const at = new Date(Date.UTC(2026, 10, 1, 10, sequence)).toISOString();
    await DB.prepare(
      `INSERT INTO voice_calls (id, agent_id, customer_id, direction, status, requested_at, recording_url, created_at, updated_at)
       VALUES (?, ?, ?, 'placed', 'completed', ?, ?, ?, ?)`,
    ).bind(id, agent.id, customerKey ? customers[customerKey].id : null, at, extra.recordingUrl ?? null, at, at).run();
    calls[key] = id;
    return id;
  };
  await call("cA1", "cA1");
  await call("cA2", "cA2");
  await call("cB1", "cB1", { recordingUrl: "https://files.example.test/recordings/shared.mp3" });
  await call("cShared", "cShared");
  await call("noCustomer", null);

  return { DB, env, request, admin, as, get, json, people, customers, calls };
}

const ids = (items) => items.map((item) => item.id).sort();

test("voice device: an employee sees only the AI calls of customers they handle", async (t) => {
  const f = await fixture(t);
  const expected = { A1: ["cA1", "cShared"], A2: ["cA2"], B1: ["cB1", "cShared"], O: [] };
  for (const [who, keys] of Object.entries(expected)) {
    const body = await f.json(await f.get(who, "/v1/device/voice/calls"));
    assert.deepEqual(ids(body.items), ids(keys.map((key) => ({ id: f.calls[key] }))), who);
  }
});

test("voice device: a manager also sees their team's AI calls, narrowed by employeeId", async (t) => {
  const f = await fixture(t);
  const all = await f.json(await f.get("MA", "/v1/device/voice/calls"));
  assert.deepEqual(ids(all.items), ids([{ id: f.calls.cA1 }, { id: f.calls.cA2 }, { id: f.calls.cShared }]));

  const me = await f.json(await f.get("MA", "/v1/device/voice/calls?employeeId=me"));
  assert.deepEqual(me.items, []);

  const team = await f.json(await f.get("MA", "/v1/device/voice/calls?employeeId=team"));
  assert.deepEqual(ids(team.items), ids([{ id: f.calls.cA1 }, { id: f.calls.cA2 }, { id: f.calls.cShared }]));

  const narrowed = await f.json(await f.get("MA", `/v1/device/voice/calls?employeeId=${f.people.A1.id}`));
  assert.deepEqual(ids(narrowed.items), ids([{ id: f.calls.cA1 }, { id: f.calls.cShared }]));

  // An employee may not use the manager-only filter at all.
  assert.equal((await f.get("A1", "/v1/device/voice/calls?employeeId=me")).status, 400);
  // An id outside the manager's own scope is refused.
  assert.equal((await f.get("MA", `/v1/device/voice/calls?employeeId=${f.people.B1.id}`)).status, 400);
});

test("voice device: a call outside the caller's scope, or with no customer, answers 404 on detail and recording", async (t) => {
  const f = await fixture(t);
  const mine = await f.get("A1", `/v1/device/voice/calls/${f.calls.cA1}`);
  assert.equal(mine.status, 200);
  assert.equal((await mine.json()).call.id, f.calls.cA1);

  assert.equal((await f.get("A1", `/v1/device/voice/calls/${f.calls.cA2}`)).status, 404);
  assert.equal((await f.get("A1", `/v1/device/voice/calls/${f.calls.noCustomer}`)).status, 404);
  assert.equal((await f.get("A1", `/v1/device/voice/calls/${f.calls.cA2}/recording`)).status, 404);

  const recording = await f.get("B1", `/v1/device/voice/calls/${f.calls.cB1}/recording`);
  assert.equal(recording.status, 200);
  const body = await recording.json();
  assert.equal(body.stored, false);
  assert.equal(body.url, "https://files.example.test/recordings/shared.mp3");
  assert.equal(body.mayExpire, true);
});
