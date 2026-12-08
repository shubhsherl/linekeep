import { z } from "zod";

import { type Clock, timestamp } from "./values";
import { interestedSql } from "../voice/repository";

export const automationRuleTypes = ["interested_no_followup"] as const;
export type AutomationRuleType = (typeof automationRuleTypes)[number];

const interestedNoFollowupParams = z.strictObject({ afterHours: z.number().int().min(1).max(720) });

/** Validates `params` against the shape its `ruleType` requires; today there is only one. */
export const automationRuleParams: Record<AutomationRuleType, z.ZodType> = {
  interested_no_followup: interestedNoFollowupParams,
};

const name = z.string().trim().min(1).max(120);
const note = z.string().trim().min(1).max(300).optional();
const cooldownHours = z.number().int().min(1).max(720);

export const automationRuleCreate = z.strictObject({
  name, enabled: z.boolean().default(true), ruleType: z.enum(automationRuleTypes), params: z.record(z.string(), z.unknown()),
  note, cooldownHours: cooldownHours.default(24),
}).refine((value) => automationRuleParams[value.ruleType].safeParse(value.params).success, {
  message: "params do not match ruleType", path: ["params"],
});
export const automationRuleUpdate = z.strictObject({
  name: name.optional(), enabled: z.boolean().optional(), params: z.record(z.string(), z.unknown()).optional(),
  note, cooldownHours: cooldownHours.optional(),
}).refine((value) => Object.values(value).some((field) => field !== undefined), { message: "Nothing to update" });

export interface AutomationRule {
  id: string;
  name: string;
  enabled: boolean;
  ruleType: AutomationRuleType;
  params: Record<string, unknown>;
  note: string | null;
  cooldownHours: number;
  createdAt: string;
  updatedAt: string;
}

interface RuleRow {
  id: string; name: string; enabled: number; rule_type: AutomationRuleType; params: string; note: string | null;
  cooldown_hours: number; created_at: string; updated_at: string;
}

function rule(row: RuleRow): AutomationRule {
  return {
    id: row.id, name: row.name, enabled: row.enabled === 1, ruleType: row.rule_type, params: JSON.parse(row.params),
    note: row.note, cooldownHours: row.cooldown_hours, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

const select = "SELECT id, name, enabled, rule_type, params, note, cooldown_hours, created_at, updated_at FROM automation_rules";

export class AutomationLimitError extends Error {}

const MAX_RULES = 50;

export interface InterestedNoFollowupCandidate {
  customerId: string;
  customerName: string;
  callId: string;
  completedAt: string;
}

export function createAutomationRepository(db: D1Database, clock: Clock = () => new Date()) {
  async function getRule(id: string): Promise<AutomationRule | null> {
    const row = await db.prepare(`${select} WHERE id = ?`).bind(id).first<RuleRow>();
    return row ? rule(row) : null;
  }

  return {
    getRule,
    async listRules(): Promise<AutomationRule[]> {
      const rows = await db.prepare(`${select} ORDER BY created_at, id`).all<RuleRow>();
      return rows.results.map(rule);
    },
    async enabledRules(): Promise<AutomationRule[]> {
      const rows = await db.prepare(`${select} WHERE enabled = 1 ORDER BY created_at, id`).all<RuleRow>();
      return rows.results.map(rule);
    },
    async createRule(input: z.input<typeof automationRuleCreate>): Promise<AutomationRule> {
      const value = automationRuleCreate.parse(input);
      const id = `aut_${crypto.randomUUID()}`, now = timestamp(clock);
      const result = await db.prepare(
        `INSERT INTO automation_rules (id, name, enabled, rule_type, params, note, cooldown_hours, created_at, updated_at)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT count(*) FROM automation_rules) < ?`,
      ).bind(id, value.name, value.enabled ? 1 : 0, value.ruleType, JSON.stringify(value.params), value.note ?? null, value.cooldownHours, now, now, MAX_RULES).run();
      if (result.meta.changes === 0) throw new AutomationLimitError();
      return (await getRule(id)) as AutomationRule;
    },
    async updateRule(id: string, input: z.input<typeof automationRuleUpdate>): Promise<AutomationRule | null> {
      const patch = automationRuleUpdate.parse(input);
      const current = await getRule(id);
      if (!current) return null;
      const merged = {
        name: patch.name ?? current.name, enabled: patch.enabled ?? current.enabled,
        params: patch.params ?? current.params, note: patch.note ?? current.note,
        cooldownHours: patch.cooldownHours ?? current.cooldownHours,
      };
      await db.prepare(
        `UPDATE automation_rules SET name = ?, enabled = ?, params = ?, note = ?, cooldown_hours = ?, updated_at = ? WHERE id = ?`,
      ).bind(merged.name, merged.enabled ? 1 : 0, JSON.stringify(merged.params), merged.note, merged.cooldownHours, timestamp(clock), id).run();
      return getRule(id);
    },
    async deleteRule(id: string): Promise<void> {
      await db.batch([
        db.prepare("DELETE FROM automation_rule_log WHERE rule_id = ?").bind(id),
        db.prepare("DELETE FROM automation_rules WHERE id = ?").bind(id),
      ]);
    },

    /**
     * Customers whose most recent completed voice call, within the last 30 days, carries a truthy interest answer,
     * completed at least `afterHours` ago, with no later outbound WhatsApp message and no later voice call of any
     * kind. Bounded to 50 candidates per tick; an older interested lead needs a human to notice, not this cron.
     */
    async interestedNoFollowupCandidates(afterHours: number, now = clock()): Promise<InterestedNoFollowupCandidate[]> {
      const scanSince = new Date(now.getTime() - 30 * 86_400_000).toISOString();
      const threshold = new Date(now.getTime() - afterHours * 3_600_000).toISOString();
      const rows = await db.prepare(
        `WITH latest AS (
          SELECT c.customer_id AS customer_id, MAX(c.updated_at) AS completed_at
          FROM voice_calls c WHERE c.status = 'completed' AND c.customer_id IS NOT NULL AND c.updated_at >= ?
          GROUP BY c.customer_id
        )
        SELECT l.customer_id, cu.name AS customer_name, c.id AS call_id, l.completed_at
        FROM latest l
        JOIN voice_calls c ON c.customer_id = l.customer_id AND c.updated_at = l.completed_at AND c.status = 'completed'
        JOIN voice_agents a ON a.id = c.agent_id
        JOIN customers cu ON cu.id = l.customer_id AND cu.archived_at IS NULL
        WHERE l.completed_at <= ?
          AND ${interestedSql}
          AND NOT EXISTS (SELECT 1 FROM whatsapp_messages m WHERE m.customer_id = l.customer_id AND m.direction = 'out' AND m.sent_at > l.completed_at)
          AND NOT EXISTS (SELECT 1 FROM voice_calls c2 WHERE c2.customer_id = l.customer_id AND c2.requested_at > l.completed_at)
        ORDER BY l.completed_at ASC
        LIMIT 50`,
      ).bind(scanSince, threshold).all<{ customer_id: string; customer_name: string; call_id: string; completed_at: string }>();
      return rows.results.map((row) => ({ customerId: row.customer_id, customerName: row.customer_name, callId: row.call_id, completedAt: row.completed_at }));
    },

    /** Claims (rule, customer) when absent or its last trigger is older than the cooldown; false when still cooling down. */
    async claim(ruleId: string, customerId: string, cooldownHours: number, now = clock()): Promise<boolean> {
      const nowIso = now.toISOString();
      const since = new Date(now.getTime() - cooldownHours * 3_600_000).toISOString();
      const result = await db.prepare(
        `INSERT INTO automation_rule_log (rule_id, customer_id, triggered_at) VALUES (?, ?, ?)
        ON CONFLICT(rule_id, customer_id) DO UPDATE SET triggered_at = excluded.triggered_at
        WHERE automation_rule_log.triggered_at < ?`,
      ).bind(ruleId, customerId, nowIso, since).run();
      return result.meta.changes > 0;
    },
  };
}
