import type { VoiceCallStatus, VoiceDirection } from "./types";

export interface AgentRow {
  id: string;
  name: string;
  provider: string;
  enabled: number;
  config: string;
  secrets: string | null;
  create_customers: number;
  store_transcripts: number;
  store_recordings: number;
  token_hash: string;
  token_created_at: string;
  last_result_at: string | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface CallRow {
  id: string;
  agent_id: string;
  customer_id: string | null;
  direction: VoiceDirection;
  phone: string | null;
  request_id: string | null;
  external_call_id: string | null;
  status: VoiceCallStatus;
  requested_by: string | null;
  requested_at: string;
  started_at: string | null;
  duration_seconds: number | null;
  summary: string | null;
  outcome: string | null;
  language: string | null;
  extracted: string | null;
  qa_score: number | null;
  transcript: string | null;
  recording_url: string | null;
  recording_key: string | null;
  error_code: string | null;
  created_at: string;
  updated_at: string;
}

/** A call row for the lists: the transcript itself is left out, and the names of the agent and the customer are joined in. */
export type CallListRow = Omit<CallRow, "transcript"> & { has_transcript: number; agent_name: string; customer_name: string | null };
export type CallDetailRow = CallRow & { agent_name: string; customer_name: string | null };

export interface CallCursor { at: string; id: string }

export interface CallFilter {
  agentId?: string;
  customerId?: string;
  status?: VoiceCallStatus;
  direction?: VoiceDirection;
  /** UTC bounds, [start, end). */
  start?: string;
  end?: string;
}

const listColumns = `c.id, c.agent_id, c.customer_id, c.direction, c.phone, c.request_id, c.external_call_id, c.status, c.requested_by,
  c.requested_at, c.started_at, c.duration_seconds, c.summary, c.outcome, c.language, c.extracted, c.qa_score,
  c.transcript IS NOT NULL AS has_transcript, c.recording_url, c.recording_key, c.error_code, c.created_at, c.updated_at,
  a.name AS agent_name, cu.name AS customer_name`;
const from = "FROM voice_calls c JOIN voice_agents a ON a.id = c.agent_id LEFT JOIN customers cu ON cu.id = c.customer_id";

const callColumns = ["id", "agent_id", "customer_id", "direction", "phone", "request_id", "external_call_id", "status", "requested_by", "requested_at",
  "started_at", "duration_seconds", "summary", "outcome", "language", "extracted", "qa_score", "transcript", "recording_url", "recording_key",
  "error_code", "created_at", "updated_at"] as const;

const WINDOW_MS = 60_000;

export function createVoiceRepository(db: D1Database) {
  const insertCallStatement = (row: CallRow) => db.prepare(
    `INSERT INTO voice_calls (${callColumns.join(", ")}) VALUES (${callColumns.map(() => "?").join(", ")})`,
  ).bind(...callColumns.map((column) => row[column]));

  return {
    // ---- agents ----
    async listAgents(): Promise<AgentRow[]> {
      return (await db.prepare("SELECT * FROM voice_agents WHERE archived_at IS NULL ORDER BY created_at, id").all<AgentRow>()).results;
    },
    getAgent(id: string): Promise<AgentRow | null> {
      return db.prepare("SELECT * FROM voice_agents WHERE id = ?").bind(id).first<AgentRow>();
    },
    async insertAgent(row: AgentRow): Promise<void> {
      await db.prepare(
        `INSERT INTO voice_agents (id, name, provider, enabled, config, secrets, create_customers, store_transcripts, store_recordings,
          token_hash, token_created_at, last_result_at, archived_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(row.id, row.name, row.provider, row.enabled, row.config, row.secrets, row.create_customers, row.store_transcripts, row.store_recordings,
        row.token_hash, row.token_created_at, row.last_result_at, row.archived_at, row.created_at, row.updated_at).run();
    },
    async saveAgent(row: AgentRow): Promise<void> {
      await db.prepare(
        `UPDATE voice_agents SET name = ?, enabled = ?, config = ?, secrets = ?, create_customers = ?, store_transcripts = ?, store_recordings = ?,
          token_hash = ?, token_created_at = ?, updated_at = ? WHERE id = ? AND archived_at IS NULL`,
      ).bind(row.name, row.enabled, row.config, row.secrets, row.create_customers, row.store_transcripts, row.store_recordings,
        row.token_hash, row.token_created_at, row.updated_at, row.id).run();
    },
    async countCalls(agentId: string): Promise<number> {
      return (await db.prepare("SELECT COUNT(*) AS n FROM voice_calls WHERE agent_id = ?").bind(agentId).first<{ n: number }>())?.n ?? 0;
    },
    async deleteAgent(id: string): Promise<void> {
      await db.batch([
        db.prepare("DELETE FROM voice_rate_counters WHERE agent_id = ?").bind(id),
        db.prepare("DELETE FROM voice_agents WHERE id = ? AND NOT EXISTS (SELECT 1 FROM voice_calls WHERE agent_id = ?)").bind(id, id),
      ]);
    },
    /** Keeps the call history: the agent is hidden, disabled, and its secrets and token are gone. */
    async archiveAgent(id: string, deadTokenHash: string, now: string): Promise<void> {
      await db.prepare(
        `UPDATE voice_agents SET archived_at = ?1, enabled = 0, secrets = NULL, config = '{}', token_hash = ?2, updated_at = ?1 WHERE id = ?3`,
      ).bind(now, deadTokenHash, id).run();
    },
    async touchResult(id: string, now: string): Promise<void> {
      await db.prepare("UPDATE voice_agents SET last_result_at = ? WHERE id = ?").bind(now, id).run();
    },
    /** Counts one result request in the agent's current minute; refuses once more than `limit` arrive. */
    async hitRate(agentId: string, limit: number, now: number): Promise<{ allowed: true } | { allowed: false; retryAfterSeconds: number }> {
      const row = await db.prepare(
        `INSERT INTO voice_rate_counters (agent_id, window_start, count) VALUES (?1, ?2, 1)
          ON CONFLICT(agent_id) DO UPDATE SET
            count = CASE WHEN window_start <= ?3 THEN 1 ELSE count + 1 END,
            window_start = CASE WHEN window_start <= ?3 THEN ?2 ELSE window_start END
          RETURNING count, window_start`,
      ).bind(agentId, new Date(now).toISOString(), new Date(now - WINDOW_MS).toISOString()).first<{ count: number; window_start: string }>();
      if (!row || row.count <= limit) return { allowed: true };
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((Date.parse(row.window_start) + WINDOW_MS - now) / 1000)) };
    },

    // ---- customers ----
    async customersByIds(ids: string[]): Promise<Map<string, { id: string; name: string; phone: string; archivedAt: string | null }>> {
      const found = new Map<string, { id: string; name: string; phone: string; archivedAt: string | null }>();
      if (ids.length === 0) return found;
      const rows = await db.prepare(`SELECT id, name, phone, archived_at FROM customers WHERE id IN (${ids.map(() => "?").join(", ")})`)
        .bind(...ids).all<{ id: string; name: string; phone: string; archived_at: string | null }>();
      for (const row of rows.results) found.set(row.id, { id: row.id, name: row.name, phone: row.phone, archivedAt: row.archived_at });
      return found;
    },
    /** The longest-standing handler of each customer, for providers whose request names one. */
    async handlersFor(ids: string[]): Promise<Map<string, { name: string; phone: string }>> {
      const found = new Map<string, { name: string; phone: string }>();
      if (ids.length === 0) return found;
      const rows = await db.prepare(
        `SELECT ce.customer_id, e.name, e.phone_number FROM customer_employees ce JOIN employees e ON e.id = ce.employee_id
          WHERE ce.customer_id IN (${ids.map(() => "?").join(", ")}) AND e.active = 1 ORDER BY ce.assigned_at DESC, e.id DESC`,
      ).bind(...ids).all<{ customer_id: string; name: string; phone_number: string | null }>();
      // Oldest assignment wins: the rows run newest first, so later rows overwrite earlier ones.
      for (const row of rows.results) found.set(row.customer_id, { name: row.name, phone: row.phone_number ?? "" });
      return found;
    },

    // ---- calls ----
    async insertCalls(rows: CallRow[]): Promise<void> {
      if (rows.length > 0) await db.batch(rows.map(insertCallStatement));
    },
    async insertCall(row: CallRow): Promise<void> {
      await insertCallStatement(row).run();
    },
    async saveCall(row: CallRow): Promise<void> {
      await db.prepare(
        `UPDATE voice_calls SET customer_id = ?, direction = ?, phone = ?, request_id = ?, external_call_id = ?, status = ?, started_at = ?,
          duration_seconds = ?, summary = ?, outcome = ?, language = ?, extracted = ?, qa_score = ?, transcript = ?, recording_url = ?,
          error_code = ?, updated_at = ? WHERE id = ?`,
      ).bind(row.customer_id, row.direction, row.phone, row.request_id, row.external_call_id, row.status, row.started_at,
        row.duration_seconds, row.summary, row.outcome, row.language, row.extracted, row.qa_score, row.transcript, row.recording_url,
        row.error_code, row.updated_at, row.id).run();
    },
    async markFailed(agentId: string, requestIds: string[], code: string, now: string): Promise<void> {
      if (requestIds.length === 0) return;
      await db.prepare(
        `UPDATE voice_calls SET status = 'failed', error_code = ?, updated_at = ? WHERE agent_id = ? AND status = 'queued'
          AND request_id IN (${requestIds.map(() => "?").join(", ")})`,
      ).bind(code, now, agentId, ...requestIds).run();
    },
    /** Customers who already have a request waiting or running with this agent since `since`. */
    async activeCustomerIds(agentId: string, customerIds: string[], since: string): Promise<Set<string>> {
      if (customerIds.length === 0) return new Set();
      const rows = await db.prepare(
        `SELECT DISTINCT customer_id FROM voice_calls WHERE agent_id = ? AND status IN ('queued', 'in_progress') AND requested_at >= ?
          AND customer_id IN (${customerIds.map(() => "?").join(", ")})`,
      ).bind(agentId, since, ...customerIds).all<{ customer_id: string }>();
      return new Set(rows.results.map((row) => row.customer_id));
    },
    /** The vendor's own call id wins over our request id. */
    async findForResult(agentId: string, externalCallId: string | null, requestId: string | null): Promise<CallRow | null> {
      if (externalCallId) {
        const row = await db.prepare("SELECT * FROM voice_calls WHERE agent_id = ? AND external_call_id = ?").bind(agentId, externalCallId).first<CallRow>();
        if (row) return row;
      }
      if (requestId) return db.prepare("SELECT * FROM voice_calls WHERE agent_id = ? AND request_id = ?").bind(agentId, requestId).first<CallRow>();
      return null;
    },
    async getCall(id: string): Promise<CallDetailRow | null> {
      return db.prepare(`SELECT c.*, a.name AS agent_name, cu.name AS customer_name ${from} WHERE c.id = ?`).bind(id).first<CallDetailRow>();
    },
    async setRecordingKey(id: string, key: string): Promise<void> {
      await db.prepare("UPDATE voice_calls SET recording_key = ? WHERE id = ?").bind(key, id).run();
    },
    async listCalls(filter: CallFilter, input: { cursor?: CallCursor; limit: number }): Promise<{ items: CallListRow[]; nextCursor: CallCursor | null }> {
      const conditions: string[] = [];
      const bindings: (string | number)[] = [];
      if (filter.agentId) { conditions.push("c.agent_id = ?"); bindings.push(filter.agentId); }
      if (filter.customerId) { conditions.push("c.customer_id = ?"); bindings.push(filter.customerId); }
      if (filter.status) { conditions.push("c.status = ?"); bindings.push(filter.status); }
      if (filter.direction) { conditions.push("c.direction = ?"); bindings.push(filter.direction); }
      if (filter.start) { conditions.push("c.requested_at >= ?"); bindings.push(filter.start); }
      if (filter.end) { conditions.push("c.requested_at < ?"); bindings.push(filter.end); }
      if (input.cursor) { conditions.push("(c.requested_at, c.id) < (?, ?)"); bindings.push(input.cursor.at, input.cursor.id); }
      const rows = await db.prepare(
        `SELECT ${listColumns} ${from} ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""} ORDER BY c.requested_at DESC, c.id DESC LIMIT ?`,
      ).bind(...bindings, input.limit + 1).all<CallListRow>();
      const more = rows.results.length > input.limit;
      const page = more ? rows.results.slice(0, input.limit) : rows.results;
      const last = page.at(-1);
      return { items: page, nextCursor: more && last ? { at: last.requested_at, id: last.id } : null };
    },
  };
}

export type VoiceRepository = ReturnType<typeof createVoiceRepository>;
