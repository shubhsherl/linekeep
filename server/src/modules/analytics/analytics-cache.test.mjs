import assert from "node:assert/strict";
import test from "node:test";

import { createDatabase, loadModule } from "../../data/test-support.mjs";

const { createAnalyticsRepository, analyticsQuery, istDate } = await loadModule("./analytics.ts");
const { createIdentityRepository } = await loadModule("./identity.ts");
const { createCallHistoryRepository } = await loadModule("./call-history.ts");

const start = "2026-10-18T12:00:00.000Z";

async function fixture(t) {
  const DB = await createDatabase(t);
  const identity = createIdentityRepository(DB, "synthetic-analytics-cache-secret-not-for-deployment", () => new Date(start));
  const employee = await identity.createEmployee({ name: "Cache Synthetic" });
  const invitation = await identity.createInvitation(employee.id, "2026-10-19T00:00:00Z");
  const { device } = await identity.redeemInvitation(invitation.invitationCode, { model: "Synthetic device" });
  let now = new Date("2026-10-18T12:00:00.000Z");
  let sequence = 0;
  const addLog = async (startedAt) => {
    sequence += 1;
    const id = `log_${sequence}`;
    await DB.prepare(
      `INSERT INTO call_logs (id, device_id, employee_id, fingerprint, started_at, duration_seconds, call_type, remote_number, created_at)
       VALUES (?, ?, ?, ?, ?, 30, 'outgoing', '+919800000001', ?)`,
    ).bind(id, device.id, employee.id, sequence.toString(16).padStart(64, "0"), startedAt, start).run();
    return id;
  };
  const query = (value) => analyticsQuery(istDate(now)).parse(value);
  const repository = () => createAnalyticsRepository(DB, () => now);
  const rows = async () => (await DB.prepare("SELECT COUNT(*) n FROM analytics_cache").first()).n;
  return { DB, addLog, query, repository, rows, tick: (ms) => { now = new Date(now.getTime() + ms); }, employee };
}

test("a range including today is cached for 10 minutes", async (t) => {
  const f = await fixture(t);
  await f.addLog("2026-10-18T05:00:00.000Z");
  const input = f.query({ from: "2026-10-18", to: "2026-10-18" });
  assert.equal((await f.repository().calls(input)).totals.total, 1);
  await f.addLog("2026-10-18T06:00:00.000Z");
  assert.equal((await f.repository().calls(input)).totals.total, 1, "served from the cache");
  f.tick(9 * 60 * 1000);
  assert.equal((await f.repository().calls(input)).totals.total, 1, "still within 10 minutes");
  f.tick(2 * 60 * 1000);
  assert.equal((await f.repository().calls(input)).totals.total, 2, "recomputed after 10 minutes");
});

test("a range that ended before today is cached for 24 hours", async (t) => {
  const f = await fixture(t);
  await f.addLog("2026-10-16T05:00:00.000Z");
  const input = f.query({ from: "2026-10-16", to: "2026-10-16" });
  assert.equal((await f.repository().calls(input)).totals.total, 1);
  await f.addLog("2026-10-16T06:00:00.000Z");
  f.tick(23 * 60 * 60 * 1000);
  assert.equal((await f.repository().calls(input)).totals.total, 1, "still cached after 23 hours");
  f.tick(2 * 60 * 60 * 1000);
  assert.equal((await f.repository().calls(input)).totals.total, 2, "recomputed after 24 hours");
});

test("the key depends on range, employees and call types, not their order", async (t) => {
  const f = await fixture(t);
  await f.addLog("2026-10-16T05:00:00.000Z");
  const repo = f.repository();
  await repo.calls(f.query({ from: "2026-10-16", to: "2026-10-16" }));
  await repo.calls(f.query({ from: "2026-10-15", to: "2026-10-16" }));
  await repo.calls(f.query({ from: "2026-10-16", to: "2026-10-16", callTypes: "outgoing,incoming" }));
  await repo.calls(f.query({ from: "2026-10-16", to: "2026-10-16", callTypes: "incoming,outgoing" }));
  await repo.calls(f.query({ from: "2026-10-16", to: "2026-10-16", employeeIds: f.employee.id }));
  assert.equal(await f.rows(), 4);
});

test("deleting a call log clears cached results", async (t) => {
  const f = await fixture(t);
  const id = await f.addLog("2026-10-16T05:00:00.000Z");
  const input = f.query({ from: "2026-10-16", to: "2026-10-16" });
  assert.equal((await f.repository().calls(input)).totals.total, 1);
  assert.equal(await createCallHistoryRepository(f.DB).markDeleted(id), true);
  assert.equal(await f.rows(), 0);
  assert.equal((await f.repository().calls(input)).totals.total, 0);
});

test("a broken cache table never fails the request", async (t) => {
  const f = await fixture(t);
  await f.addLog("2026-10-16T05:00:00.000Z");
  await f.DB.prepare("DROP TABLE analytics_cache").run();
  const result = await f.repository().calls(f.query({ from: "2026-10-16", to: "2026-10-16" }));
  assert.equal(result.totals.total, 1);
});
