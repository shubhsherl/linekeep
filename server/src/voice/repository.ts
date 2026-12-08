import { likeEscape } from "../data/activity";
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
  /** JSON of the follow-up options; null means the defaults (off). */
  interested_follow_up: string | null;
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
  /** The short code of the language the call was asked to start in; null means the vendor's default. */
  requested_language: string | null;
  /** The note typed in Call with AI, for the call's detail. */
  request_note: string | null;
  /** The vendor's sentiment word, lower case. */
  sentiment: string | null;
  /** Set once, by a guarded update, when the interested follow-up ran for this call; never written by `saveCall`. */
  followup_done_at: string | null;
  followup_status: string | null;
  followup_reason: string | null;
  followup_employee_id: string | null;
  created_at: string;
  updated_at: string;
}

/** A call row for the lists: the transcript itself is left out, and the names of the agent and the customer are joined in. */
interface CallJoined { agent_name: string; agent_provider: string; agent_follow_up: string | null; customer_name: string | null; followup_employee_name: string | null }
export type CallListRow = Omit<CallRow, "transcript"> & CallJoined & { has_transcript: number };
export type CallDetailRow = CallRow & CallJoined;

export interface CallCursor { at: string; id: string }

export interface CallFilter {
  agentId?: string;
  customerId?: string;
  status?: VoiceCallStatus;
  direction?: VoiceDirection;
  /** UTC bounds, [start, end). */
  start?: string;
  end?: string;
  outcome?: string;
  /** A literal text searched in the customer's name, the phone and the business name answer. */
  q?: string;
  interested?: boolean;
  hasRecording?: boolean;
  hasTranscript?: boolean;
  /** Restricts to calls whose customer is handled by one of these employees; a call with no customer never matches. Never undefined-means-all when sent: an empty array matches nothing. */
  employeeIds?: string[];
}

const listColumns = `c.id, c.agent_id, c.customer_id, c.direction, c.phone, c.request_id, c.external_call_id, c.status, c.requested_by,
  c.requested_at, c.started_at, c.duration_seconds, c.summary, c.outcome, c.language, c.sentiment, c.extracted, c.qa_score,
  c.transcript IS NOT NULL AS has_transcript, c.recording_url, c.recording_key, c.error_code, c.requested_language, c.request_note, c.created_at, c.updated_at,
  c.followup_done_at, c.followup_status, c.followup_reason, c.followup_employee_id, fe.name AS followup_employee_name,
  a.name AS agent_name, a.provider AS agent_provider, a.interested_follow_up AS agent_follow_up, cu.name AS customer_name`;
const from = `FROM voice_calls c JOIN voice_agents a ON a.id = c.agent_id LEFT JOIN customers cu ON cu.id = c.customer_id
  LEFT JOIN employees fe ON fe.id = c.followup_employee_id`;

/** Where an agent's round-robin position is kept: the id of the employee assigned last. */
export const cursorKey = (agentId: string) => `voice.rr.${agentId}`;

const callColumns = ["id", "agent_id", "customer_id", "direction", "phone", "request_id", "external_call_id", "status", "requested_by", "requested_at",
  "started_at", "duration_seconds", "summary", "outcome", "language", "sentiment", "extracted", "qa_score", "transcript", "recording_url", "recording_key",
  "error_code", "requested_language", "request_note", "created_at", "updated_at"] as const;

// The interest answer of a call: the agent's configured interest field when it has one (a plain dotted name), else `interested`.
const interestPath = `('$.' || CASE WHEN COALESCE(json_extract(a.interested_follow_up, '$.interestField'), 'interested') GLOB '*[^A-Za-z0-9_.]*'
  THEN 'interested' ELSE COALESCE(json_extract(a.interested_follow_up, '$.interestField'), 'interested') END)`;
const truthy = (path: string) => `(json_type(c.extracted, ${path}) = 'true' OR (json_type(c.extracted, ${path}) = 'text'
  AND lower(trim(json_extract(c.extracted, ${path}))) IN ('yes', 'true', 'interested', 'haan', 'हाँ', 'हां')))`;
export const interestedSql = truthy(interestPath);

function whereOf(filter: CallFilter, cursor?: CallCursor): { clause: string; bindings: (string | number)[] } {
  const conditions: string[] = [];
  const bindings: (string | number)[] = [];
  if (filter.agentId) { conditions.push("c.agent_id = ?"); bindings.push(filter.agentId); }
  if (filter.customerId) { conditions.push("c.customer_id = ?"); bindings.push(filter.customerId); }
  if (filter.status) { conditions.push("c.status = ?"); bindings.push(filter.status); }
  if (filter.direction) { conditions.push("c.direction = ?"); bindings.push(filter.direction); }
  if (filter.start) { conditions.push("c.requested_at >= ?"); bindings.push(filter.start); }
  if (filter.end) { conditions.push("c.requested_at < ?"); bindings.push(filter.end); }
  if (filter.outcome) { conditions.push("c.outcome = ?"); bindings.push(filter.outcome); }
  if (filter.q) {
    const pattern = `%${likeEscape(filter.q)}%`;
    conditions.push(`(cu.name LIKE ? ESCAPE '\\' OR c.phone LIKE ? ESCAPE '\\' OR json_extract(c.extracted, '$.business_name') LIKE ? ESCAPE '\\')`);
    bindings.push(pattern, pattern, pattern);
  }
  if (filter.interested) conditions.push(interestedSql);
  if (filter.hasRecording) conditions.push("(c.recording_key IS NOT NULL OR c.recording_url IS NOT NULL)");
  if (filter.hasTranscript) conditions.push("c.transcript IS NOT NULL");
  if (filter.employeeIds) {
    if (filter.employeeIds.length === 0) conditions.push("0");
    else {
      conditions.push(`c.customer_id IN (SELECT customer_id FROM customer_employees WHERE employee_id IN (${filter.employeeIds.map(() => "?").join(", ")}))`);
      bindings.push(...filter.employeeIds);
    }
  }
  if (cursor) { conditions.push("(c.requested_at, c.id) < (?, ?)"); bindings.push(cursor.at, cursor.id); }
  return { clause: conditions.length ? `WHERE ${conditions.join(" AND ")}` : "", bindings };
}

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
          interested_follow_up, token_hash, token_created_at, last_result_at, archived_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(row.id, row.name, row.provider, row.enabled, row.config, row.secrets, row.create_customers, row.store_transcripts, row.store_recordings,
        row.interested_follow_up, row.token_hash, row.token_created_at, row.last_result_at, row.archived_at, row.created_at, row.updated_at).run();
    },
    async saveAgent(row: AgentRow): Promise<void> {
      await db.prepare(
        `UPDATE voice_agents SET name = ?, enabled = ?, config = ?, secrets = ?, create_customers = ?, store_transcripts = ?, store_recordings = ?,
          interested_follow_up = ?, token_hash = ?, token_created_at = ?, updated_at = ? WHERE id = ? AND archived_at IS NULL`,
      ).bind(row.name, row.enabled, row.config, row.secrets, row.create_customers, row.store_transcripts, row.store_recordings,
        row.interested_follow_up, row.token_hash, row.token_created_at, row.updated_at, row.id).run();
    },
    async countCalls(agentId: string): Promise<number> {
      return (await db.prepare("SELECT COUNT(*) AS n FROM voice_calls WHERE agent_id = ?").bind(agentId).first<{ n: number }>())?.n ?? 0;
    },
    async deleteAgent(id: string): Promise<void> {
      await db.batch([
        db.prepare("DELETE FROM voice_rate_counters WHERE agent_id = ?").bind(id),
        db.prepare("DELETE FROM voice_agents WHERE id = ? AND NOT EXISTS (SELECT 1 FROM voice_calls WHERE agent_id = ?)").bind(id, id),
        // Its round-robin cursor goes with it (only if the agent really went).
        db.prepare("DELETE FROM app_settings WHERE key = ? AND NOT EXISTS (SELECT 1 FROM voice_agents WHERE id = ?)").bind(cursorKey(id), id),
      ]);
    },
    /** Keeps the call history: the agent is hidden, disabled, and its secrets and token are gone. */
    async archiveAgent(id: string, deadTokenHash: string, now: string): Promise<void> {
      await db.batch([
        db.prepare(
          `UPDATE voice_agents SET archived_at = ?1, enabled = 0, secrets = NULL, config = '{}', interested_follow_up = NULL, token_hash = ?2, updated_at = ?1 WHERE id = ?3`,
        ).bind(now, deadTokenHash, id),
        db.prepare("DELETE FROM app_settings WHERE key = ?").bind(cursorKey(id)),
      ]);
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
          duration_seconds = ?, summary = ?, outcome = ?, language = ?, sentiment = ?, extracted = ?, qa_score = ?, transcript = ?, recording_url = ?,
          error_code = ?, updated_at = ? WHERE id = ?`,
      ).bind(row.customer_id, row.direction, row.phone, row.request_id, row.external_call_id, row.status, row.started_at,
        row.duration_seconds, row.summary, row.outcome, row.language, row.sentiment, row.extracted, row.qa_score, row.transcript, row.recording_url,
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
      return db.prepare(
        `SELECT c.*, a.name AS agent_name, a.provider AS agent_provider, a.interested_follow_up AS agent_follow_up, cu.name AS customer_name,
          fe.name AS followup_employee_name ${from} WHERE c.id = ?`,
      ).bind(id).first<CallDetailRow>();
    },
    async setRecordingKey(id: string, key: string): Promise<void> {
      await db.prepare("UPDATE voice_calls SET recording_key = ? WHERE id = ?").bind(key, id).run();
    },
    async listCalls(filter: CallFilter, input: { cursor?: CallCursor; limit: number }): Promise<{ items: CallListRow[]; nextCursor: CallCursor | null }> {
      const { clause, bindings } = whereOf(filter, input.cursor);
      const rows = await db.prepare(
        `SELECT ${listColumns} ${from} ${clause} ORDER BY c.requested_at DESC, c.id DESC LIMIT ?`,
      ).bind(...bindings, input.limit + 1).all<CallListRow>();
      const more = rows.results.length > input.limit;
      const page = more ? rows.results.slice(0, input.limit) : rows.results;
      const last = page.at(-1);
      return { items: page, nextCursor: more && last ? { at: last.requested_at, id: last.id } : null };
    },
    /** Totals over the filtered calls; the caller bounds the range so the scan stays small. */
    async callStats(filter: CallFilter): Promise<{ total: number; connected: number; avgDurationSeconds: number | null; interested: number; callbacks: number }> {
      const { clause, bindings } = whereOf(filter);
      const row = await db.prepare(
        `SELECT COUNT(*) AS total, COALESCE(SUM(c.status = 'completed'), 0) AS connected,
          AVG(CASE WHEN c.status = 'completed' AND c.duration_seconds > 0 THEN c.duration_seconds END) AS avg_duration,
          COALESCE(SUM(${interestedSql}), 0) AS interested, COALESCE(SUM(${truthy("'$.callback_requested'")}), 0) AS callbacks
          ${from} ${clause}`,
      ).bind(...bindings).first<{ total: number; connected: number; avg_duration: number | null; interested: number; callbacks: number }>();
      return {
        total: row?.total ?? 0, connected: row?.connected ?? 0, avgDurationSeconds: row?.avg_duration === null || row?.avg_duration === undefined ? null : Math.round(row.avg_duration),
        interested: row?.interested ?? 0, callbacks: row?.callbacks ?? 0,
      };
    },
    /** The outcomes seen in the filtered calls (ignoring an outcome filter itself), most common first. */
    async outcomeCounts(filter: CallFilter): Promise<{ value: string; count: number }[]> {
      const { clause, bindings } = whereOf({ ...filter, outcome: undefined });
      const rows = await db.prepare(
        `SELECT c.outcome AS value, COUNT(*) AS count ${from} ${clause ? `${clause} AND` : "WHERE"} c.outcome IS NOT NULL GROUP BY c.outcome ORDER BY count DESC, value LIMIT 30`,
      ).bind(...bindings).all<{ value: string; count: number }>();
      return rows.results;
    },
    /** Calls whose vendor recording link has not been copied yet, for agents set to keep copies; a few at random so one stuck link cannot starve the rest. */
    async pendingRecordings(since: string, limit: number): Promise<string[]> {
      const rows = await db.prepare(
        `SELECT c.id FROM voice_calls c JOIN voice_agents a ON a.id = c.agent_id
          WHERE c.recording_url IS NOT NULL AND c.recording_key IS NULL AND c.requested_at >= ? AND a.store_recordings = 1 AND a.archived_at IS NULL
          ORDER BY random() LIMIT ?`,
      ).bind(since, limit).all<{ id: string }>();
      return rows.results.map((row) => row.id);
    },

    // ---- interested follow-up ----
    /** True for the one caller that gets to run the follow-up of this call. The guard is the `followup_done_at IS NULL` condition. */
    async claimFollowUp(callId: string, now: string): Promise<boolean> {
      const result = await db.prepare("UPDATE voice_calls SET followup_done_at = ?, followup_status = 'pending' WHERE id = ? AND followup_done_at IS NULL").bind(now, callId).run();
      return result.meta.changes > 0;
    },
    async finishFollowUp(callId: string, status: string, reason: string | null, employeeId: string | null): Promise<void> {
      await db.prepare("UPDATE voice_calls SET followup_status = ?, followup_reason = ?, followup_employee_id = ? WHERE id = ?").bind(status, reason, employeeId, callId).run();
    },
    /** The customer's longest-standing active handler who is not a manager. */
    activeHandler(customerId: string): Promise<{ id: string; name: string } | null> {
      return db.prepare(
        `SELECT e.id, e.name FROM customer_employees ce JOIN employees e ON e.id = ce.employee_id
          WHERE ce.customer_id = ? AND e.active = 1 AND e.role <> 'manager' ORDER BY ce.assigned_at, e.id LIMIT 1`,
      ).bind(customerId).first<{ id: string; name: string }>();
    },
    /** The listed employees who can take a customer now: active, and not managers. */
    async usableEmployees(ids: string[]): Promise<Map<string, { id: string; name: string; phone: string }>> {
      const found = new Map<string, { id: string; name: string; phone: string }>();
      if (ids.length === 0) return found;
      const rows = await db.prepare(
        `SELECT id, name, phone_number FROM employees WHERE active = 1 AND role = 'employee' AND id IN (${ids.map(() => "?").join(", ")})`,
      ).bind(...ids).all<{ id: string; name: string; phone_number: string | null }>();
      for (const row of rows.results) found.set(row.id, { id: row.id, name: row.name, phone: row.phone_number ?? "" });
      return found;
    },
    async roundRobinCursor(agentId: string): Promise<string | null> {
      return (await db.prepare("SELECT value FROM app_settings WHERE key = ?").bind(cursorKey(agentId)).first<{ value: string }>())?.value ?? null;
    },
    /**
     * Adds `employeeId` as a handler (existing handlers stay) and moves the agent's cursor to them in one batch. Every statement only
     * acts while the cursor is still `expected`, so two results racing for the same turn cannot both take it; false means it lost.
     */
    async assignRoundRobin(agentId: string, customerId: string, employeeId: string, expected: string | null, now: string): Promise<boolean> {
      const key = cursorKey(agentId);
      const stillExpected = "(SELECT value FROM app_settings WHERE key = ?1) IS ?2";
      const [assigned] = await db.batch([
        db.prepare(
          `INSERT INTO customer_employees (customer_id, employee_id, assigned_at)
            SELECT ?3, e.id, ?4 FROM employees e WHERE e.id = ?5 AND e.active = 1 AND e.role = 'employee' AND ${stillExpected}
            ON CONFLICT(customer_id, employee_id) DO NOTHING`,
        ).bind(key, expected, customerId, now, employeeId),
        db.prepare(`UPDATE customers SET updated_at = ?3 WHERE id = ?4 AND ${stillExpected}`).bind(key, expected, now, customerId),
        db.prepare(
          `INSERT INTO app_settings (key, value, encrypted, updated_at) SELECT ?1, ?3, 0, ?4 WHERE ${stillExpected}
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        ).bind(key, expected, employeeId, now),
      ]);
      return assigned.meta.changes > 0;
    },
    /** Whether a template message (not failed) went to the customer since `since`. */
    async hasRecentTemplate(customerId: string, since: string): Promise<boolean> {
      return (await db.prepare(
        "SELECT 1 AS found FROM whatsapp_messages WHERE customer_id = ? AND direction = 'out' AND message_type = 'template' AND status <> 'failed' AND sent_at >= ? LIMIT 1",
      ).bind(customerId, since).first()) !== null;
    },
    /** Fills a blank district and/or state of the customer; values already there are never replaced. Returns the fields it set. */
    async fillLocation(customerId: string, district: string | null, state: string | null, now: string): Promise<("district" | "state")[]> {
      const current = await db.prepare("SELECT district, state FROM customers WHERE id = ? AND archived_at IS NULL").bind(customerId).first<{ district: string | null; state: string | null }>();
      if (!current) return [];
      const fields: ("district" | "state")[] = [];
      if (district && !current.district) fields.push("district");
      if (state && !current.state) fields.push("state");
      if (fields.length === 0) return [];
      await db.prepare(
        "UPDATE customers SET district = COALESCE(district, ?1), state = COALESCE(state, ?2), updated_at = ?3 WHERE id = ?4",
      ).bind(fields.includes("district") ? district : null, fields.includes("state") ? state : null, now, customerId).run();
      return fields;
    },
  };
}

export type VoiceRepository = ReturnType<typeof createVoiceRepository>;
