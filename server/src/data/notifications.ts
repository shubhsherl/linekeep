import { type Clock, timestamp } from "./values";
import type { PushData } from "../push/fcm";

export interface NotificationItem {
  id: string;
  type: PushData["type"];
  customerId: string | null;
  customerName: string | null;
  title: string;
  body: string;
  createdAt: string;
  read: boolean;
}

interface NotificationRow {
  id: string; type: PushData["type"]; customer_id: string | null; customer_name: string | null;
  title: string; body: string; created_at: string; read_at: string | null;
}

function item(row: NotificationRow): NotificationItem {
  return {
    id: row.id, type: row.type, customerId: row.customer_id, customerName: row.customer_name,
    title: row.title, body: row.body, createdAt: row.created_at, read: row.read_at !== null,
  };
}

const columns = "id, type, customer_id, customer_name, title, body, created_at, read_at";

export interface NotificationCursor { at: string; id: string }

export function createNotificationsRepository(db: D1Database, clock: Clock = () => new Date()) {
  return {
    /** One row per employee; the same record behind the push, so the device feed survives even when the push itself fails. */
    async insertMany(employeeIds: string[], data: PushData): Promise<void> {
      const ids = [...new Set(employeeIds)];
      if (ids.length === 0) return;
      const now = timestamp(clock);
      await db.batch(ids.map((employeeId) => db.prepare(
        `INSERT INTO notifications (id, employee_id, type, customer_id, customer_name, title, body, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(`ntf_${crypto.randomUUID()}`, employeeId, data.type, data.customerId, data.customerName, data.title, data.body, now)));
    },

    /** Newest-first, scoped to one employee. */
    async list(employeeId: string, options: { cursor?: NotificationCursor; limit: number }): Promise<{ items: NotificationItem[]; nextCursor: NotificationCursor | null }> {
      const limit = Math.min(Math.max(options.limit, 1), 100);
      const cursor = options.cursor;
      const rows = await db.prepare(
        `SELECT ${columns} FROM notifications WHERE employee_id = ?
        ${cursor ? "AND (created_at < ? OR (created_at = ? AND id < ?))" : ""}
        ORDER BY created_at DESC, id DESC LIMIT ?`,
      ).bind(employeeId, ...(cursor ? [cursor.at, cursor.at, cursor.id] : []), limit + 1).all<NotificationRow>();
      const page = rows.results.slice(0, limit);
      const next = rows.results.length > limit ? page[page.length - 1] : undefined;
      return { items: page.map(item), nextCursor: next ? { at: next.created_at, id: next.id } : null };
    },

    async unreadCount(employeeId: string): Promise<number> {
      const row = await db.prepare("SELECT count(*) AS count FROM notifications WHERE employee_id = ? AND read_at IS NULL")
        .bind(employeeId).first<{ count: number }>();
      return row?.count ?? 0;
    },

    /** Idempotent; false when the id does not belong to this employee (unknown or someone else's). */
    async markRead(employeeId: string, id: string): Promise<boolean> {
      const result = await db.prepare(
        "UPDATE notifications SET read_at = COALESCE(read_at, ?) WHERE id = ? AND employee_id = ?",
      ).bind(timestamp(clock), id, employeeId).run();
      return result.meta.changes > 0;
    },

    /** Marks the most recent unread notifications read, bounded so the write stays small. Returns how many changed. */
    async markAllRead(employeeId: string, cap = 500): Promise<number> {
      const result = await db.prepare(
        `UPDATE notifications SET read_at = ? WHERE id IN (
          SELECT id FROM notifications WHERE employee_id = ? AND read_at IS NULL ORDER BY created_at DESC, id DESC LIMIT ?)`,
      ).bind(timestamp(clock), employeeId, cap).run();
      return result.meta.changes;
    },

    /** Deletes rows older than `days`; returns how many. */
    async purgeOlderThan(days: number, now: Date): Promise<number> {
      const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString();
      const result = await db.prepare("DELETE FROM notifications WHERE created_at < ?").bind(cutoff).run();
      return result.meta.changes;
    },
  };
}
