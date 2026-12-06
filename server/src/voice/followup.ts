import { z } from "zod";

import type { ActivityEvent } from "../activity/record";
import type { Env } from "../env";
import { notifyAssigned } from "../push/notify";
import { whatsappConfig } from "../whatsapp/cloud";
import { introParam, prepareIntro, sendIntros, type IntroInput } from "../modules/whatsapp/bulk-intro";
import type { CallRow, VoiceRepository } from "./repository";
import { cleanText, isValidPath, readPath } from "./text";
import type { AgentRow } from "./repository";

/**
 * What happens when a completed call says the person is interested: hand the customer to the next employee in the agent's
 * list (unless a non-manager already handles them), send an intro template, and fill a blank district and state.
 */
export const MAX_FOLLOW_UP_EMPLOYEES = 10;
const INTRO_WINDOW_MS = 24 * 60 * 60_000;

const path = z.string().trim().min(1).max(120).refine(isValidPath, "must be a path such as interested or answers.city");

export const followUpTemplate = z.strictObject({
  name: z.string().regex(/^[a-z0-9_]{1,512}$/),
  language: z.string().regex(/^[a-z]{2,3}(_[A-Z]{2})?$/),
  params: z.array(introParam).max(20),
});

export const followUpInput = z.strictObject({
  enabled: z.boolean(),
  interestField: path,
  assignEmployeeIds: z.array(z.string().min(1).max(256)).max(MAX_FOLLOW_UP_EMPLOYEES),
  template: followUpTemplate,
  districtField: path,
  stateField: path,
  updateCustomerLocation: z.boolean(),
}).partial();
export type FollowUpInput = z.infer<typeof followUpInput>;

export interface FollowUpOptions {
  enabled: boolean;
  interestField: string;
  assignEmployeeIds: string[];
  template: z.infer<typeof followUpTemplate>;
  districtField: string;
  stateField: string;
  updateCustomerLocation: boolean;
}

export const defaultFollowUp: FollowUpOptions = {
  enabled: false,
  interestField: "interested",
  assignEmployeeIds: [],
  template: { name: "intro_message_english", language: "en", params: [] },
  districtField: "district",
  stateField: "state",
  updateCustomerLocation: true,
};

/** The stored options laid over the defaults; anything unreadable falls back to the default for that key. */
export function readFollowUp(stored: string | null): FollowUpOptions {
  let parsed: unknown = {};
  try { parsed = stored ? JSON.parse(stored) : {}; } catch { /* defaults */ }
  const partial = followUpInput.safeParse(parsed);
  return mergeFollowUp(defaultFollowUp, partial.success ? partial.data : {});
}

export function mergeFollowUp(base: FollowUpOptions, change: FollowUpInput): FollowUpOptions {
  return {
    enabled: change.enabled ?? base.enabled,
    interestField: change.interestField ?? base.interestField,
    assignEmployeeIds: change.assignEmployeeIds ? [...new Set(change.assignEmployeeIds)] : base.assignEmployeeIds,
    template: change.template ?? base.template,
    districtField: change.districtField ?? base.districtField,
    stateField: change.stateField ?? base.stateField,
    updateCustomerLocation: change.updateCustomerLocation ?? base.updateCustomerLocation,
  };
}

const yes = new Set(["yes", "true", "interested", "haan", "हाँ", "हां"]);

/** True for the boolean true and for the words yes, true, interested, haan and हाँ in any case; everything else is not interest. */
export function isInterested(value: unknown): boolean {
  if (value === true) return true;
  return typeof value === "string" && yes.has(value.trim().toLowerCase());
}

export interface FollowUpDeps {
  /** WhatsApp is switched on in Config (and so configured). */
  whatsapp: boolean;
  after: (work: Promise<unknown>) => Promise<void>;
  /** Activity events are collected here and written once by the caller. */
  events: ActivityEvent[];
  now: Date;
}

function parseObject(text: string | null): unknown {
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

const place = (extracted: unknown, field: string): string | null => cleanText(readPath(extracted, field), 80);

/** The next usable employee after the cursor, in the configured order, wrapping around. */
function nextEmployee<T extends { id: string }>(order: string[], usable: Map<string, T>, cursor: string | null): T | null {
  const start = cursor === null ? -1 : order.indexOf(cursor);
  for (let step = 1; step <= order.length; step++) {
    const found = usable.get(order[(start + step) % order.length]);
    if (found) return found;
  }
  return null;
}

type IntroOutcome = { status: "sent" | "failed" | "skipped"; reason?: string };

async function sendIntro(
  env: Env, repository: VoiceRepository, options: FollowUpOptions, deps: FollowUpDeps,
  customer: { id: string; name: string; phone: string }, employee: { name: string; phone: string },
): Promise<IntroOutcome> {
  const config = whatsappConfig(env);
  if (!deps.whatsapp || !config) return { status: "skipped", reason: "whatsapp_off" };
  if (await repository.hasRecentTemplate(customer.id, new Date(deps.now.getTime() - INTRO_WINDOW_MS).toISOString())) {
    return { status: "skipped", reason: "recent_template" };
  }
  const intro: IntroInput = { template: { name: options.template.name, language: options.template.language, params: options.template.params } };
  let prepared;
  try {
    prepared = await prepareIntro(env, config, intro, { type: "admin", id: "system" });
  } catch {
    return { status: "failed", reason: "template_unavailable" };
  }
  const sent = await sendIntros(env, prepared, [{ customerId: customer.id, name: customer.name, phone: customer.phone, handler: employee }]);
  return sent.results[0] ?? { status: "failed", reason: "send_failed" };
}

/**
 * Runs the follow-up for one saved call, at most once per call. Nothing happens (and nothing is marked) until the call is completed and
 * its extracted answers say the person is interested, so a first delivery without answers does not use up the call's one follow-up.
 * Never throws: a failure is recorded on the call as the fixed status `error`.
 */
export async function runFollowUp(env: Env, repository: VoiceRepository, agent: AgentRow, call: CallRow, deps: FollowUpDeps): Promise<void> {
  const options = readFollowUp(agent.interested_follow_up);
  if (!options.enabled || call.status !== "completed" || !call.customer_id || call.followup_done_at) return;
  const extracted = parseObject(call.extracted);
  if (!isInterested(readPath(extracted, options.interestField))) return;
  if (!(await repository.claimFollowUp(call.id, deps.now.toISOString()))) return;
  try {
    await followUp(env, repository, agent, call, options, extracted, deps);
  } catch {
    console.log(JSON.stringify({ job: "voice-followup", status: "error" }));
    await repository.finishFollowUp(call.id, "error", null, null).catch(() => undefined);
  }
}

async function followUp(
  env: Env, repository: VoiceRepository, agent: AgentRow, call: CallRow, options: FollowUpOptions, extracted: unknown, deps: FollowUpDeps,
): Promise<void> {
  const customerId = call.customer_id!;
  const stamp = deps.now.toISOString();
  const customer = (await repository.customersByIds([customerId])).get(customerId);
  if (!customer || customer.archivedAt) {
    await repository.finishFollowUp(call.id, "skipped_no_customer", null, null);
    return;
  }
  const target = { type: "customer" as const, id: customer.id, label: customer.name };
  if (options.updateCustomerLocation) {
    const fields = await repository.fillLocation(customer.id, place(extracted, options.districtField), place(extracted, options.stateField), stamp);
    if (fields.length > 0) {
      deps.events.push({ actor: { type: "system" }, channel: "system", category: "customer", action: "updated", target, details: { fields } });
    }
  }
  const followupEvent = (details: Record<string, unknown>): ActivityEvent => ({
    actor: { type: "system" }, channel: "system", category: "voice", action: "followup", target, details: { agent: agent.name, ...details },
  });
  const handler = await repository.activeHandler(customer.id);
  if (handler) {
    await repository.finishFollowUp(call.id, "skipped_already_assigned", null, handler.id);
    deps.events.push(followupEvent({ assigned: false, template: false, reason: "already_assigned" }));
    return;
  }
  let employee: { id: string; name: string; phone: string } | null = null;
  for (let attempt = 0; attempt < 3 && !employee; attempt++) {
    const cursor = await repository.roundRobinCursor(agent.id);
    const candidate = nextEmployee(options.assignEmployeeIds, await repository.usableEmployees(options.assignEmployeeIds), cursor);
    if (!candidate) break;
    if (await repository.assignRoundRobin(agent.id, customer.id, candidate.id, cursor, stamp)) employee = candidate;
  }
  if (!employee) {
    await repository.finishFollowUp(call.id, "skipped_no_employee", null, null);
    deps.events.push(followupEvent({ assigned: false, template: false, reason: "no_employee" }));
    return;
  }
  deps.events.push({
    actor: { type: "system" }, channel: "system", category: "customer", action: "assigned", target,
    details: { employees: [employee.name], auto: true, source: "ai_call" },
  });
  await deps.after(notifyAssigned(env, customer, [employee.id]).catch(() => undefined));
  const intro = await sendIntro(env, repository, options, deps, customer, employee);
  const status = intro.status === "sent" ? "assigned_sent" : intro.status === "failed" ? "assigned_send_failed" : "assigned_send_skipped";
  await repository.finishFollowUp(call.id, status, intro.reason ?? null, employee.id);
  deps.events.push(followupEvent({ assigned: true, template: intro.status === "sent", ...(intro.reason ? { reason: intro.reason } : {}) }));
}
