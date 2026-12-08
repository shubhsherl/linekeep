import assert from "node:assert/strict";
import test from "node:test";

import { createDatabase, enableFeatures, loadModule } from "../../data/test-support.mjs";

const { createApp } = await loadModule("../app.ts");
const { createIdentityRepository } = await loadModule("./identity.ts");
const { createCustomerRepository } = await loadModule("./customers.ts");
const { notifyNewMessage, notifyAssigned, notifyFollowup } = await loadModule("../push/notify.ts");

const adminSecret = "synthetic-notifications-admin-secret-not-for-deployment";
const tokenSecret = "synthetic-notifications-token-secret-not-for-deployment";

async function fixture(t, { fcm = false } = {}) {
  const DB = await createDatabase(t);
  await enableFeatures(DB);
  const identity = createIdentityRepository(DB, tokenSecret);
  const env = {
    DB, TOKEN_HASH_SECRET: tokenSecret, LOCAL_ADMIN_SECRET: adminSecret, ENVIRONMENT: "development",
    ...(fcm ? { FCM_SERVICE_ACCOUNT: JSON.stringify({ client_email: "push@linekeep-test.iam.gserviceaccount.com", private_key: "unused", project_id: "linekeep-test" }) } : {}),
  };
  const app = createApp();
  const request = (path, init = {}) => app.request(new URL(path, "http://127.0.0.1"), init, env);
  const employee = async (name) => identity.createEmployee({ name });
  const enroll = async (employeeId) => identity.redeemInvitation((await identity.createInvitation(employeeId, "2099-01-01T00:00:00Z")).invitationCode, { model: "Synthetic" });
  const device = (deviceToken, method, path, body) => request(path, {
    method, headers: { Authorization: `Bearer ${deviceToken}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const list = (deviceToken, query = "") => device(deviceToken, "GET", `/v1/device/notifications${query}`);
  const unreadCount = (deviceToken) => device(deviceToken, "GET", "/v1/device/notifications/unread-count");
  const markRead = (deviceToken, id) => device(deviceToken, "POST", `/v1/device/notifications/${id}/read`);
  const markAllRead = (deviceToken) => device(deviceToken, "POST", "/v1/device/notifications/read-all");
  const rows = async (employeeId) => (await DB.prepare("SELECT * FROM notifications WHERE employee_id = ? ORDER BY created_at, id").bind(employeeId).all()).results;
  const customers = createCustomerRepository(DB);
  return { DB, env, request, employee, enroll, list, unreadCount, markRead, markAllRead, rows, customers };
}

test("list: newest first and cursor pagination scoped to the caller", async (t) => {
  const f = await fixture(t);
  const alice = await f.employee("Alice");
  const bob = await f.employee("Bob");
  const aliceDevice = await f.enroll(alice.id);
  const bobDevice = await f.enroll(bob.id);
  for (let index = 0; index < 3; index++) {
    await f.DB.prepare(
      "INSERT INTO notifications (id, employee_id, type, customer_id, customer_name, title, body, created_at) VALUES (?, ?, 'message', NULL, NULL, 't', 'b', ?)",
    ).bind(`ntf_${crypto.randomUUID()}`, alice.id, new Date(Date.now() - (3 - index) * 1000).toISOString()).run();
  }
  await f.DB.prepare(
    "INSERT INTO notifications (id, employee_id, type, customer_id, customer_name, title, body, created_at) VALUES (?, ?, 'message', NULL, NULL, 't', 'b', ?)",
  ).bind(`ntf_${crypto.randomUUID()}`, bob.id, new Date().toISOString()).run();

  const page1 = await (await f.list(aliceDevice.deviceToken, "?limit=2")).json();
  assert.equal(page1.items.length, 2);
  assert.ok(page1.nextCursor);
  const page2 = await (await f.list(aliceDevice.deviceToken, `?limit=2&cursor=${encodeURIComponent(page1.nextCursor)}`)).json();
  assert.equal(page2.items.length, 1);
  assert.equal(page2.nextCursor, null);
  assert.equal(new Set([...page1.items, ...page2.items].map((item) => item.id)).size, 3);

  const bobList = await (await f.list(bobDevice.deviceToken)).json();
  assert.equal(bobList.items.length, 1);
});

test("unread-count reflects read state", async (t) => {
  const f = await fixture(t);
  const alice = await f.employee("Alice");
  const aliceDevice = await f.enroll(alice.id);
  await f.DB.prepare(
    "INSERT INTO notifications (id, employee_id, type, customer_id, customer_name, title, body, created_at) VALUES (?, ?, 'message', NULL, NULL, 't', 'b', ?)",
  ).bind(`ntf_${crypto.randomUUID()}`, alice.id, new Date().toISOString()).run();
  assert.equal((await (await f.unreadCount(aliceDevice.deviceToken)).json()).count, 1);
});

test("mark-one-read: own id succeeds, someone else's id (or an unknown one) answers 404", async (t) => {
  const f = await fixture(t);
  const alice = await f.employee("Alice");
  const bob = await f.employee("Bob");
  const aliceDevice = await f.enroll(alice.id);
  const bobDevice = await f.enroll(bob.id);
  const id = `ntf_${crypto.randomUUID()}`;
  await f.DB.prepare(
    "INSERT INTO notifications (id, employee_id, type, customer_id, customer_name, title, body, created_at) VALUES (?, ?, 'message', NULL, NULL, 't', 'b', ?)",
  ).bind(id, alice.id, new Date().toISOString()).run();

  const foreign = await f.markRead(bobDevice.deviceToken, id);
  assert.equal(foreign.status, 404);

  const unknown = await f.markRead(aliceDevice.deviceToken, "ntf_00000000-0000-0000-0000-000000000000");
  assert.equal(unknown.status, 404);

  const ok = await f.markRead(aliceDevice.deviceToken, id);
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).status, "read");
  assert.equal((await (await f.unreadCount(aliceDevice.deviceToken)).json()).count, 0);
});

test("mark-all-read updates only the caller's unread rows, capped", async (t) => {
  const f = await fixture(t);
  const alice = await f.employee("Alice");
  const bob = await f.employee("Bob");
  const aliceDevice = await f.enroll(alice.id);
  const bobDevice = await f.enroll(bob.id);
  for (let index = 0; index < 3; index++) {
    await f.DB.prepare(
      "INSERT INTO notifications (id, employee_id, type, customer_id, customer_name, title, body, created_at) VALUES (?, ?, 'message', NULL, NULL, 't', 'b', ?)",
    ).bind(`ntf_${crypto.randomUUID()}`, alice.id, new Date(Date.now() - index * 1000).toISOString()).run();
  }
  await f.DB.prepare(
    "INSERT INTO notifications (id, employee_id, type, customer_id, customer_name, title, body, created_at) VALUES (?, ?, 'message', NULL, NULL, 't', 'b', ?)",
  ).bind(`ntf_${crypto.randomUUID()}`, bob.id, new Date().toISOString()).run();

  const result = await (await f.markAllRead(aliceDevice.deviceToken)).json();
  assert.equal(result.updated, 3);
  assert.equal((await (await f.unreadCount(aliceDevice.deviceToken)).json()).count, 0);
  assert.equal((await (await f.unreadCount(bobDevice.deviceToken)).json()).count, 1);
});

test("notifyNewMessage, notifyAssigned and notifyFollowup each persist a notifications row even without a configured FCM account", async (t) => {
  const f = await fixture(t, { fcm: false });
  const alice = await f.employee("Alice");
  const customer = await f.customers.createCustomer({ name: "Asha", phone: "9876500001", employeeIds: [alice.id] });

  await notifyNewMessage(f.env, customer.id);
  await notifyAssigned(f.env, customer, [alice.id]);
  await notifyFollowup(f.env, [alice.id], customer, "please follow up");

  const rows = await f.rows(alice.id);
  assert.deepEqual(rows.map((row) => row.type).sort(), ["assigned", "followup", "message"]);
});

test("the same push functions persist a notifications row when FCM is configured too", async (t) => {
  const f = await fixture(t, { fcm: true });
  const alice = await f.employee("Alice");
  const customer = await f.customers.createCustomer({ name: "Asha", phone: "9876500001", employeeIds: [alice.id] });

  await notifyFollowup(f.env, [alice.id], customer, "please follow up");
  const rows = await f.rows(alice.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].type, "followup");
});
