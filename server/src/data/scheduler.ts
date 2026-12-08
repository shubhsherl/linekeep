import { z } from "zod";

import { type Clock, timestamp, utcTimestamp } from "./values";

export const scheduledActionTypes = ["whatsapp_template", "ai_call", "notify_employee"] as const;
export type ScheduledActionType = (typeof scheduledActionTypes)[number];
export const scheduledActionStatuses = ["pending", "running", "done", "failed", "canceled"] as const;
export type ScheduledActionStatus = (typeof scheduledActionStatuses)[number];

const templateParam = z.string().trim().min(1).max(1024).regex(/^[^\n\r\t]*$/);
export const whatsappTemplateActionPayload = z.strictObject({
  template: z.strictObject({
    name: z.string().regex(/^[a-z0-9_]{1,512}$/),
    language: z.string().regex(/^[a-z]{2,3}(_[A-Z]{2})?$/).default("en_US"),
    params: z.array(templateParam).max(20).default([]),
  }),
});
export const aiCallActionPayload = z.strictObject({
  agentId: z.string().regex(/^vag_[0-9a-f-]{36}$/), language: z.string().trim().min(1).max(40).optional(),
  note: z.string().trim().min(1).max(500).optional(),
});
export const notifyEmployeeActionPayload = z.strictObject({ note: z.string().trim().min(1).max(300).optional() });

const customerIdsInput = z.array(z.string().min(1).max(256)).min(1).max(200);
const noteField = z.string().trim().min(1).max(500).optional();
const futureRunAt = utcTimestamp.refine((value) => Date.parse(value) > Date.now(), "must be strictly in the future");

/** One scheduled action per request, applied to every listed customer. `payload` shape depends on `actionType`. */
export const scheduledActionCreate = z.discriminatedUnion("actionType", [
  z.strictObject({ customerIds: customerIdsInput, actionType: z.literal("whatsapp_template"), runAt: futureRunAt, payload: whatsappTemplateActionPayload, note: noteField }),
  z.strictObject({ customerIds: customerIdsInput, actionType: z.literal("ai_call"), runAt: futureRunAt, payload: aiCallActionPayload, note: noteField }),
  z.strictObject({ customerIds: customerIdsInput, actionType: z.literal("notify_employee"), runAt: futureRunAt, payload: notifyEmployeeActionPayload, note: noteField }),
]);
export type ScheduledActionCreate = z.infer<typeof scheduledActionCreate>;

export interface ScheduledActionCursor { at: string; id: string }

export interface ScheduledActionFilter {
  status?: ScheduledActionStatus;
  actionType?: ScheduledActionType;
  customerId?: string;
  from?: string;
  to?: string;
}

export interface ScheduledActionItem {
  id: string;
  customerId: string;
  customerName: string | null;
  customerPhone: string | null;
  actionType: ScheduledActionType;
  runAt: string;
  status: ScheduledActionStatus;
  payload: unknown;
  note: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  ranAt: string | null;
  errorReason: string | null;
}

interface ScheduledActionRow {
  id: string; customer_id: string; customer_name: string | null; customer_phone: string | null;
  action_type: ScheduledActionType; run_at: string; status: ScheduledActionStatus; payload: string;
  note: string | null; created_by: string | null; created_at: string; updated_at: string;
  ran_at: string | null; error_reason: string | null;
}

function item(row: ScheduledActionRow): ScheduledActionItem {
  return {
    id: row.id, customerId: row.customer_id, customerName: row.customer_name, customerPhone: row.customer_phone,
    actionType: row.action_type, runAt: row.run_at, status: row.status, payload: JSON.parse(row.payload),
    note: row.note, createdBy: row.created_by, createdAt: row.created_at, updatedAt: row.updated_at,
    ranAt: row.ran_at, errorReason: row.error_reason,
  };
}

const select = `SELECT s.id, s.customer_id, c.name AS customer_name, c.phone AS customer_phone, s.action_type, s.run_at,
  s.status, s.payload, s.note, s.created_by, s.created_at, s.updated_at, s.ran_at, s.error_reason
  FROM scheduled_actions s LEFT JOIN customers c ON c.id = s.customer_id`;

function whereOf(filter: ScheduledActionFilter, cursor?: ScheduledActionCursor): { clause: string; binds: (string | number)[] } {
  const clauses: string[] = [];
  const binds: (string | number)[] = [];
  if (filter.status) { clauses.push("s.status = ?"); binds.push(filter.status); }
  if (filter.actionType) { clauses.push("s.action_type = ?"); binds.push(filter.actionType); }
  if (filter.customerId) { clauses.push("s.customer_id = ?"); binds.push(filter.customerId); }
  if (filter.from) { clauses.push("s.run_at >= ?"); binds.push(filter.from); }
  if (filter.to) { clauses.push("s.run_at <= ?"); binds.push(filter.to); }
  if (cursor) { clauses.push("(s.run_at < ? OR (s.run_at = ? AND s.id < ?))"); binds.push(cursor.at, cursor.at, cursor.id); }
  return { clause: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "", binds };
}

export function createSchedulerRepository(db: D1Database, clock: Clock = () => new Date()) {
  async function get(id: string): Promise<ScheduledActionItem | null> {
    const row = await db.prepare(`${select} WHERE s.id = ?`).bind(id).first<ScheduledActionRow>();
    return row ? item(row) : null;
  }

  return {
    get,

    /** One row per customer id; the caller has already checked each customer exists and is unarchived. */
    async insertMany(
      customerIds: string[], value: { actionType: ScheduledActionType; runAt: string; payload: unknown; note: string | undefined },
      createdBy: string | null,
    ): Promise<string[]> {
      const now = timestamp(clock);
      const payload = JSON.stringify(value.payload);
      const ids = customerIds.map(() => `sch_${crypto.randomUUID()}`);
      await db.batch(customerIds.map((customerId, index) => db.prepare(
        `INSERT INTO scheduled_actions (id, customer_id, action_type, run_at, status, payload, note, created_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`,
      ).bind(ids[index], customerId, value.actionType, value.runAt, payload, value.note ?? null, createdBy, now, now)));
      return ids;
    },

    async list(filter: ScheduledActionFilter, options: { cursor?: ScheduledActionCursor; limit: number }): Promise<{ items: ScheduledActionItem[]; nextCursor: ScheduledActionCursor | null }> {
      const limit = Math.min(Math.max(options.limit, 1), 100);
      const { clause, binds } = whereOf(filter, options.cursor);
      const rows = await db.prepare(`${select} ${clause} ORDER BY s.run_at DESC, s.id DESC LIMIT ?`).bind(...binds, limit + 1).all<ScheduledActionRow>();
      const page = rows.results.slice(0, limit);
      const next = rows.results.length > limit ? page[page.length - 1] : undefined;
      return { items: page.map(item), nextCursor: next ? { at: next.run_at, id: next.id } : null };
    },

    /** Pending -> canceled only. */
    async cancel(id: string): Promise<"ok" | "not_found" | "not_pending"> {
      const current = await db.prepare("SELECT status FROM scheduled_actions WHERE id = ?").bind(id).first<{ status: ScheduledActionStatus }>();
      if (!current) return "not_found";
      if (current.status !== "pending") return "not_pending";
      await db.prepare("UPDATE scheduled_actions SET status = 'canceled', updated_at = ? WHERE id = ?").bind(timestamp(clock), id).run();
      return "ok";
    },

    /**
     * Due rows, oldest first, claimed by moving them to 'running' before the caller acts on them: a crash mid-batch
     * then leaves a visible 'running' row rather than one that looks never picked up.
     */
    async claimDue(limit: number, nowIso = timestamp(clock)): Promise<ScheduledActionItem[]> {
      const due = await db.prepare(
        "SELECT id FROM scheduled_actions WHERE status = 'pending' AND run_at <= ? ORDER BY run_at, id LIMIT ?",
      ).bind(nowIso, limit).all<{ id: string }>();
      if (due.results.length === 0) return [];
      const ids = due.results.map((row) => row.id);
      const now = timestamp(clock);
      await db.batch(ids.map((id) => db.prepare(
        "UPDATE scheduled_actions SET status = 'running', updated_at = ? WHERE id = ? AND status = 'pending'",
      ).bind(now, id)));
      const claimed = await db.prepare(`${select} WHERE s.id IN (${ids.map(() => "?").join(",")})`).bind(...ids).all<ScheduledActionRow>();
      const byId = new Map(claimed.results.map((row) => [row.id, item(row)]));
      // Keep the due order, not the order SQLite returned the IN clause.
      return ids.map((id) => byId.get(id)).filter((entry): entry is ScheduledActionItem => entry !== undefined);
    },

    async markDone(id: string): Promise<void> {
      const now = timestamp(clock);
      await db.prepare("UPDATE scheduled_actions SET status = 'done', ran_at = ?, updated_at = ? WHERE id = ?").bind(now, now, id).run();
    },

    async markFailed(id: string, reason: string): Promise<void> {
      const now = timestamp(clock);
      await db.prepare("UPDATE scheduled_actions SET status = 'failed', ran_at = ?, updated_at = ?, error_reason = ? WHERE id = ?")
        .bind(now, now, reason.slice(0, 300), id).run();
    },
  };
}
