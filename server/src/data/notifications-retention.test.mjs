import assert from "node:assert/strict";
import test from "node:test";

import { createDatabase, enableFeatures, loadModule } from "./test-support.mjs";

const { default: worker } = await loadModule("../index.ts");
const { createIdentityRepository } = await loadModule("./identity.ts");
const { createNotificationsRepository } = await loadModule("./notifications.ts");

const tokenSecret = "synthetic-notifications-retention-token-secret-not-for-deployment";
// 00:00 IST on 2026-10-18.
const midnight = Date.parse("2026-10-17T18:30:00.000Z");

async function fixture(t) {
  const DB = await createDatabase(t);
  await enableFeatures(DB);
  const employee = await createIdentityRepository(DB, tokenSecret).createEmployee({ name: "Alice" });
  const env = { DB };
  // Jobs other than the notifications purge need bindings (RECORDINGS, WhatsApp credentials, ...) this minimal
  // environment does not provide; they fail independently and the run throws afterwards, but the purge itself
  // (the last job in the chain) has already run by then, so its effect is still observable.
  const tick = async (scheduledTime) => { try { await worker.scheduled({ scheduledTime }, env); } catch { /* unrelated jobs */ } };
  const add = async (daysOld) => {
    const createdAt = new Date(midnight - daysOld * 86_400_000).toISOString();
    await DB.prepare(
      "INSERT INTO notifications (id, employee_id, type, customer_id, customer_name, title, body, created_at) VALUES (?, ?, 'message', NULL, NULL, 'Title', 'Body', ?)",
    ).bind(`ntf_${crypto.randomUUID()}`, employee.id, createdAt).run();
  };
  const count = async () => (await DB.prepare("SELECT count(*) AS count FROM notifications").first()).count;
  return { DB, tick, add, count };
}

test("purgeOlderThan removes only rows past the retention window", async (t) => {
  const f = await fixture(t);
  const repository = createNotificationsRepository(f.DB);
  await f.add(100);
  await f.add(10);
  const removed = await repository.purgeOlderThan(90, new Date(midnight));
  assert.equal(removed, 1);
  assert.equal(await f.count(), 1);
});

test("the half-hourly cron purges notifications older than 90 days at most once per IST day", async (t) => {
  const f = await fixture(t);
  await f.add(100);
  await f.tick(midnight);
  assert.equal(await f.count(), 0);

  await f.add(100);
  await f.tick(midnight + 30 * 60_000);
  assert.equal(await f.count(), 1);

  await f.tick(midnight + 24 * 60 * 60_000);
  assert.equal(await f.count(), 0);
});
