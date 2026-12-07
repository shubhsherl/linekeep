import { recordActivity, recordActivityBatch, type ActivityEvent, type ActivitySource } from "../activity/record";
import { createCustomerRepository, CustomerAssignmentError, CustomerPhoneExistsError, normalizePhone } from "../data/customers";
import type { Env } from "../env";
import { ApiError } from "../http/errors";
import { notifyAssigned } from "../push/notify";
import { defaultHandlerKey } from "../settings/fields";
import { maskSecret } from "../settings/service";
import { SettingsEncryptionUnavailableError } from "../settings/store";
import { checkFieldValue, fieldsByKey, tidyValue } from "./fields";
import { getProvider } from "./providers";
import { copyRecording } from "./recording";
import { createVoiceRepository, type AgentRow, type CallDetailRow, type CallListRow, type CallRow, type VoiceRepository } from "./repository";
import { defaultFollowUp, isInterested, mergeFollowUp, readFollowUp, runFollowUp, type FollowUpInput, type FollowUpOptions } from "./followup";
import type { VoiceLanguage } from "./languages";
import { generateToken, hashToken, openSecrets, sealSecrets } from "./secrets";
import { readPath, sha256Hex } from "./text";
import { allowLocalVendor, postToVendor, type VendorFailure } from "./url-guard";
import type { DispatchItem, GuideBlock, NormalizedVoiceResult, ProviderAgent, VoiceCallStatus, VoiceProvider } from "./types";

export const MAX_CALLS_PER_REQUEST = 25;
export const DEDUP_WINDOW_MS = 30 * 60_000;
export const RESULT_RATE_PER_MINUTE = 300;
export const MAX_NOTE_LENGTH = 500;

const terminal = new Set<VoiceCallStatus>(["completed", "failed", "no_answer", "busy", "other"]);
const rank = (status: VoiceCallStatus) => (status === "queued" ? 0 : status === "in_progress" ? 1 : 2);

const invalid = (message: string) => new ApiError(400, "INVALID_REQUEST", message);
const notFound = () => new ApiError(404, "NOT_FOUND", "Voice agent not found");

// ---------------------------------------------------------------- agents

export interface SecretState { set: boolean; hint: string | null; unreadable?: boolean }

export interface AgentDto {
  id: string;
  name: string;
  provider: string;
  providerLabel: string | null;
  enabled: boolean;
  config: Record<string, string>;
  secrets: Record<string, SecretState>;
  options: { createCustomers: boolean; storeTranscripts: boolean; storeRecordings: boolean };
  interestedFollowUp: FollowUpOptions;
  resultUrl: string;
  tokenCreatedAt: string;
  lastResultAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** Fixed codes: provider_unavailable, secrets_unreadable, not_configured. */
  problems: string[];
  setup: GuideBlock[];
}

function readConfig(row: AgentRow): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(row.config);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch {
    return {};
  }
}

export const resultUrlFor = (origin: string, agentId: string) => `${origin}/v1/webhooks/voice/${agentId}`;
const headerLineFor = (token: string | null) => `Authorization: Bearer ${token ?? "<your Linekeep token>"}`;

function missingRequired(provider: VoiceProvider, config: Record<string, string>, secrets: Record<string, string>): boolean {
  return provider.fields.some((field) => field.required && !(field.secret ? secrets : config)[field.key]);
}

/** What the dashboard sees of an agent. Secrets appear only as {set, hint}; the token only when it was just generated. */
export async function describeAgent(env: Env, row: AgentRow, origin: string, token: string | null = null): Promise<AgentDto> {
  const provider = getProvider(row.provider);
  const config = readConfig(row);
  const secrets = await openSecrets(env, row.id, row.secrets);
  const problems: string[] = [];
  if (!provider) problems.push("provider_unavailable");
  if (secrets === null) problems.push("secrets_unreadable");
  else if (provider && missingRequired(provider, config, secrets)) problems.push("not_configured");
  const secretStates: Record<string, SecretState> = {};
  const visible: Record<string, string> = {};
  for (const field of provider?.fields ?? []) {
    if (field.secret) {
      const value = secrets?.[field.key];
      secretStates[field.key] = secrets === null ? { set: false, hint: null, unreadable: true } : { set: Boolean(value), hint: maskSecret(value) };
    } else if (config[field.key] !== undefined) visible[field.key] = config[field.key];
  }
  const resultUrl = resultUrlFor(origin, row.id);
  return {
    id: row.id,
    name: row.name,
    provider: row.provider,
    providerLabel: provider?.label ?? null,
    enabled: row.enabled === 1,
    config: visible,
    secrets: secretStates,
    options: { createCustomers: row.create_customers === 1, storeTranscripts: row.store_transcripts === 1, storeRecordings: row.store_recordings === 1 },
    interestedFollowUp: readFollowUp(row.interested_follow_up),
    resultUrl,
    tokenCreatedAt: row.token_created_at,
    lastResultAt: row.last_result_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    problems,
    setup: provider && secrets !== null
      ? provider.setupGuide({ id: row.id, name: row.name, config, secrets }, { resultUrl, headerLine: headerLineFor(token) })
      : [],
  };
}

export interface AgentInput {
  name?: string;
  enabled?: boolean;
  config?: Record<string, string>;
  /** A string replaces the secret, null clears it, an absent key keeps it. */
  secrets?: Record<string, string | null>;
  options?: { createCustomers?: boolean; storeTranscripts?: boolean; storeRecordings?: boolean };
  interestedFollowUp?: FollowUpInput;
}

/** Applies the submitted fields over the stored ones and checks the result against the provider's schema. */
function mergeFields(env: Env, provider: VoiceProvider, current: { config: Record<string, string>; secrets: Record<string, string> }, input: AgentInput, creating: boolean) {
  const fields = fieldsByKey(provider);
  const config = { ...current.config };
  const secrets = { ...current.secrets };
  if (creating) for (const field of provider.fields) if (!field.secret && field.default !== undefined) config[field.key] = field.default;
  for (const [key, value] of Object.entries(input.config ?? {})) {
    const field = fields.get(key);
    if (!field || field.secret) throw invalid(`Unknown field "${key.slice(0, 40)}" for ${provider.label}`);
    const tidy = tidyValue(field, value);
    if (tidy === "") delete config[key]; else config[key] = tidy;
  }
  for (const [key, value] of Object.entries(input.secrets ?? {})) {
    const field = fields.get(key);
    if (!field?.secret) throw invalid(`Unknown field "${key.slice(0, 40)}" for ${provider.label}`);
    if (value === null) { delete secrets[key]; continue; }
    const tidy = tidyValue(field, value);
    if (tidy === "") delete secrets[key]; else secrets[key] = tidy;
  }
  const local = allowLocalVendor(env);
  const all: Record<string, string> = { ...config, ...secrets };
  for (const field of provider.fields) {
    const value = all[field.key];
    if (value === undefined) {
      if (field.required) throw invalid(`${field.label} is required`);
      continue;
    }
    const reason = checkFieldValue(field, value, local);
    if (reason) throw invalid(`${field.label} ${reason}`);
  }
  const cross = provider.validate?.(all);
  if (cross) throw invalid(`${fields.get(cross[0])?.label ?? cross[0]} ${cross[1]}`);
  return { config, secrets };
}

async function sealOrFail(env: Env, id: string, secrets: Record<string, string>): Promise<string | null> {
  try {
    return await sealSecrets(env, id, secrets);
  } catch (error) {
    if (error instanceof SettingsEncryptionUnavailableError) throw new ApiError(503, "NOT_CONFIGURED", error.message);
    throw error;
  }
}

/**
 * The follow-up options after a change, validated: the listed employees must be active and not managers (`invalid_employee`),
 * and an enabled follow-up needs at least one. `json` is what to store; an untouched, never-saved option stays null.
 */
async function mergeFollowUpInput(
  env: Env, base: FollowUpOptions, input: FollowUpInput | undefined, stored: string | null,
): Promise<{ options: FollowUpOptions; json: string | null }> {
  if (!input) return { options: base, json: stored };
  const options = mergeFollowUp(base, input);
  const ids = options.assignEmployeeIds;
  if (ids.length > 0 && (await createVoiceRepository(env.DB).usableEmployees(ids)).size !== ids.length) {
    throw new ApiError(400, "invalid_employee", "Choose employees who are active and not managers");
  }
  if (options.enabled && ids.length === 0) throw invalid("Choose at least one employee for the follow-up");
  return { options, json: JSON.stringify(options) };
}

function changedKeys(before: Record<string, string>, after: Record<string, string>): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((key) => before[key] !== after[key]);
}

export async function createAgent(env: Env, input: AgentInput & { name: string; provider: string }, now = new Date()): Promise<{ row: AgentRow; token: string }> {
  const provider = getProvider(input.provider);
  if (!provider) throw invalid("Unknown voice provider");
  const name = input.name.trim();
  if (!name) throw invalid("Name is required");
  const { config, secrets } = mergeFields(env, provider, { config: {}, secrets: {} }, input, true);
  const id = `vag_${crypto.randomUUID()}`;
  const token = generateToken();
  const stamp = now.toISOString();
  const row: AgentRow = {
    id, name, provider: provider.id, enabled: input.enabled === false ? 0 : 1, config: JSON.stringify(config), secrets: await sealOrFail(env, id, secrets),
    create_customers: input.options?.createCustomers === false ? 0 : 1, store_transcripts: input.options?.storeTranscripts ? 1 : 0,
    store_recordings: input.options?.storeRecordings ? 1 : 0, interested_follow_up: (await mergeFollowUpInput(env, defaultFollowUp, input.interestedFollowUp, null)).json,
    token_hash: await hashToken(token), token_created_at: stamp,
    last_result_at: null, archived_at: null, created_at: stamp, updated_at: stamp,
  };
  await createVoiceRepository(env.DB).insertAgent(row);
  return { row, token };
}

export async function updateAgent(env: Env, id: string, input: AgentInput, now = new Date()): Promise<{ row: AgentRow; fields: string[] }> {
  const repository = createVoiceRepository(env.DB);
  const row = await repository.getAgent(id);
  if (!row || row.archived_at) throw notFound();
  const provider = getProvider(row.provider);
  if (!provider) throw new ApiError(409, "INVALID_STATE", "This agent's provider is no longer available");
  const secrets = await openSecrets(env, row.id, row.secrets);
  // An unreadable blob is replaced only when every secret is supplied again.
  const before = readConfig(row);
  const { config, secrets: nextSecrets } = mergeFields(env, provider, { config: before, secrets: secrets ?? {} }, input, false);
  const followUp = await mergeFollowUpInput(env, readFollowUp(row.interested_follow_up), input.interestedFollowUp, row.interested_follow_up);
  const fields = [...changedKeys(before, config), ...changedKeys(secrets ?? {}, nextSecrets)];
  const next: AgentRow = {
    ...row,
    name: input.name === undefined ? row.name : input.name.trim() || row.name,
    enabled: input.enabled === undefined ? row.enabled : input.enabled ? 1 : 0,
    config: JSON.stringify(config),
    secrets: await sealOrFail(env, row.id, nextSecrets),
    create_customers: input.options?.createCustomers === undefined ? row.create_customers : input.options.createCustomers ? 1 : 0,
    store_transcripts: input.options?.storeTranscripts === undefined ? row.store_transcripts : input.options.storeTranscripts ? 1 : 0,
    store_recordings: input.options?.storeRecordings === undefined ? row.store_recordings : input.options.storeRecordings ? 1 : 0,
    interested_follow_up: followUp.json,
    updated_at: now.toISOString(),
  };
  if (next.name !== row.name) fields.push("name");
  for (const [key, label] of [["create_customers", "createCustomers"], ["store_transcripts", "storeTranscripts"], ["store_recordings", "storeRecordings"], ["interested_follow_up", "interestedFollowUp"]] as const) {
    if (next[key] !== row[key]) fields.push(label);
  }
  await repository.saveAgent(next);
  return { row: next, fields };
}

export async function rotateToken(env: Env, id: string, now = new Date()): Promise<{ row: AgentRow; token: string }> {
  const repository = createVoiceRepository(env.DB);
  const row = await repository.getAgent(id);
  if (!row || row.archived_at) throw notFound();
  const token = generateToken();
  const next = { ...row, token_hash: await hashToken(token), token_created_at: now.toISOString(), updated_at: now.toISOString() };
  await repository.saveAgent(next);
  return { row: next, token };
}

/** Deletes an agent; one that has calls is archived instead so its history stays readable. */
export async function removeAgent(env: Env, id: string, now = new Date()): Promise<{ row: AgentRow; mode: "deleted" | "archived" }> {
  const repository = createVoiceRepository(env.DB);
  const row = await repository.getAgent(id);
  if (!row || row.archived_at) throw notFound();
  if ((await repository.countCalls(id)) === 0) {
    await repository.deleteAgent(id);
    // A call could have been recorded between the count and the delete; the delete is conditional, so archive in that case.
    if (!(await repository.getAgent(id))) return { row, mode: "deleted" };
  }
  await repository.archiveAgent(id, await hashToken(generateToken()), now.toISOString());
  return { row, mode: "archived" };
}

// ---------------------------------------------------------------- calls

export interface CallDto {
  id: string;
  agentId: string;
  agentName: string;
  customer: { id: string; name: string } | null;
  direction: "placed" | "received";
  phone: string | null;
  status: VoiceCallStatus;
  requestedBy: string | null;
  isTest: boolean;
  requestedAt: string;
  startedAt: string | null;
  durationSeconds: number | null;
  summary: string | null;
  outcome: string | null;
  language: string | null;
  extracted: Record<string, unknown> | null;
  qaScore: number | null;
  hasTranscript: boolean;
  recording: { stored: boolean; url: string; mayExpire: boolean } | null;
  errorCode: string | null;
  /** The vendor's own call id. */
  externalCallId: string | null;
  sentiment: string | null;
  /** The answer to the interest question: true, false, or null when the call has none. */
  interested: boolean | null;
  hasRecording: boolean;
  /** When the vendor's copy of the recording stops working; null when unknown or when we hold our own copy. */
  recordingExpiresAt: string | null;
  /** Short code of the language the call was asked to start in; null means the vendor's default. */
  requestedLanguage: string | null;
  updatedAt: string;
  /** What the interested follow-up did, as fixed codes; null while it has not run. */
  followUp: { status: string; reason: string | null; employee: { id: string; name: string } | null } | null;
}

function parseExtracted(text: string | null): Record<string, unknown> | null {
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The call's interest answer by the agent's own interest field (default `interested`): true, false, or null when the call has none. */
function interestAnswer(row: CallListRow | CallDetailRow): boolean | null {
  const answer = readPath(parseExtracted(row.extracted), readFollowUp(row.agent_follow_up).interestField);
  return answer === undefined || answer === null ? null : isInterested(answer);
}

/** When the vendor's own recording link stops working, for vendors that say; null once we hold a copy. */
function linkExpiry(row: CallListRow | CallDetailRow): string | null {
  const days = getProvider(row.agent_provider)?.recordingLinkDays;
  if (!days || !row.recording_url || row.recording_key) return null;
  return new Date(Date.parse(row.started_at ?? row.requested_at) + days * 86_400_000).toISOString();
}

export function callDto(row: CallListRow | CallDetailRow): CallDto {
  const stored = row.recording_key !== null;
  return {
    id: row.id,
    agentId: row.agent_id,
    agentName: row.agent_name,
    customer: row.customer_id && row.customer_name !== null ? { id: row.customer_id, name: row.customer_name } : null,
    direction: row.direction,
    phone: row.phone,
    status: row.status,
    requestedBy: row.requested_by?.replace(/^test:/, "") ?? null,
    isTest: row.requested_by?.startsWith("test:") ?? false,
    requestedAt: row.requested_at,
    startedAt: row.started_at,
    durationSeconds: row.duration_seconds,
    summary: row.summary,
    outcome: row.outcome,
    language: row.language,
    extracted: parseExtracted(row.extracted),
    qaScore: row.qa_score,
    hasTranscript: "has_transcript" in row ? row.has_transcript === 1 : row.transcript !== null,
    recording: stored
      ? { stored: true, url: `/v1/admin/voice/calls/${row.id}/recording`, mayExpire: false }
      : row.recording_url ? { stored: false, url: row.recording_url, mayExpire: true } : null,
    errorCode: row.error_code,
    externalCallId: row.external_call_id,
    sentiment: row.sentiment,
    interested: interestAnswer(row),
    hasRecording: row.recording_key !== null || row.recording_url !== null,
    recordingExpiresAt: linkExpiry(row),
    requestedLanguage: row.requested_language,
    followUp: row.followup_status && row.followup_status !== "pending"
      ? { status: row.followup_status, reason: row.followup_reason, employee: row.followup_employee_id && row.followup_employee_name ? { id: row.followup_employee_id, name: row.followup_employee_name } : null }
      : null,
    updatedAt: row.updated_at,
  };
}

export interface CallDetailDto extends CallDto {
  /** The stored transcript; null when the agent does not keep transcripts. */
  transcript: string | null;
  /** What Linekeep asked the vendor to do, for a call it placed; never an address or a token. */
  request: {
    requestId: string | null; requestedAt: string; requestedBy: string | null; language: string | null; note: string | null;
    dispatch: { status: "accepted" | "failed"; reason: string | null };
  } | null;
}

export function callDetailDto(row: CallDetailRow): CallDetailDto {
  return {
    ...callDto(row),
    transcript: row.transcript,
    request: row.requested_by
      ? {
        requestId: row.request_id, requestedAt: row.requested_at, requestedBy: row.requested_by.replace(/^test:/, ""), language: row.requested_language,
        note: row.request_note, dispatch: row.error_code ? { status: "failed", reason: row.error_code } : { status: "accepted", reason: null },
      }
      : null,
  };
}

export type CallRequestResult = { customerId: string; status: "queued" | "skipped" | "failed"; reason?: string };

function providerAgent(row: AgentRow, secrets: Record<string, string>): ProviderAgent {
  return { id: row.id, name: row.name, config: readConfig(row), secrets };
}

const baseCall = (now: string): Pick<CallRow, "created_at" | "updated_at" | "started_at" | "duration_seconds" | "summary" | "outcome" | "language" | "sentiment" | "extracted" | "qa_score" | "transcript" | "recording_url" | "recording_key" | "error_code" | "requested_language" | "request_note" | "external_call_id" | "followup_done_at" | "followup_status" | "followup_reason" | "followup_employee_id"> => ({
  created_at: now, updated_at: now, started_at: null, duration_seconds: null, summary: null, outcome: null, language: null, sentiment: null, extracted: null,
  qa_score: null, transcript: null, recording_url: null, recording_key: null, error_code: null, requested_language: null, request_note: null, external_call_id: null,
  followup_done_at: null, followup_status: null, followup_reason: null, followup_employee_id: null,
});

/** Sends the batches to the vendor and marks the calls whose batch it did not accept as failed with a fixed reason. */
async function dispatch(
  env: Env, repository: VoiceRepository, agent: AgentRow, provider: VoiceProvider, items: DispatchItem[], test: boolean,
): Promise<Map<string, VendorFailure>> {
  const failures = new Map<string, VendorFailure>();
  const secrets = await openSecrets(env, agent.id, agent.secrets);
  if (secrets === null) {
    for (const item of items) failures.set(item.requestId, "not_configured");
  } else {
    const batchKey = `lk-${(await sha256Hex(items.map((item) => item.requestId).join(","))).slice(0, 40)}`;
    const requests = provider.buildDispatch(providerAgent(agent, secrets), items, { test, batchKey });
    const outcomes = await Promise.all(requests.map(async (request) => ({ request, outcome: await postToVendor(env, request) })));
    for (const { request, outcome } of outcomes) {
      if (!outcome.ok) for (const requestId of request.requestIds) failures.set(requestId, outcome.reason);
    }
    // A provider that produced no request for an item (an unusable template) did not dispatch it.
    const covered = new Set(requests.flatMap((request) => request.requestIds));
    for (const item of items) if (!covered.has(item.requestId)) failures.set(item.requestId, "not_configured");
  }
  const byReason = new Map<string, string[]>();
  for (const [requestId, reason] of failures) byReason.set(reason, [...(byReason.get(reason) ?? []), requestId]);
  const now = new Date().toISOString();
  for (const [reason, ids] of byReason) await repository.markFailed(agent.id, ids, reason, now);
  return failures;
}

async function loadCallableAgent(env: Env, agentId: string): Promise<{ row: AgentRow; provider: VoiceProvider }> {
  const row = await createVoiceRepository(env.DB).getAgent(agentId);
  if (!row || row.archived_at) throw notFound();
  const provider = getProvider(row.provider);
  if (!provider) throw new ApiError(409, "INVALID_STATE", "This agent's provider is no longer available");
  if (row.enabled !== 1) throw new ApiError(409, "agent_disabled", "This voice agent is switched off");
  return { row, provider };
}

export async function requestCalls(
  env: Env, source: ActivitySource,
  input: { agentId: string; customerIds: string[]; note: string | null; language: VoiceLanguage | null; requestedBy: string },
  now = new Date(),
): Promise<{ agent: { id: string; name: string }; results: CallRequestResult[] }> {
  const { row, provider } = await loadCallableAgent(env, input.agentId);
  const repository = createVoiceRepository(env.DB);
  const ids = [...new Set(input.customerIds)];
  const customers = await repository.customersByIds(ids);
  const busy = await repository.activeCustomerIds(row.id, ids, new Date(now.getTime() - DEDUP_WINDOW_MS).toISOString());
  const results = new Map<string, CallRequestResult>();
  const eligible: { customer: { id: string; name: string; phone: string }; requestId: string }[] = [];
  for (const id of ids) {
    const customer = customers.get(id);
    if (!customer || customer.archivedAt) results.set(id, { customerId: id, status: "skipped", reason: "customer_unavailable" });
    else if (!normalizePhone(customer.phone)) results.set(id, { customerId: id, status: "skipped", reason: "invalid_phone" });
    else if (busy.has(id)) results.set(id, { customerId: id, status: "skipped", reason: "already_requested" });
    else eligible.push({ customer, requestId: `vrq_${crypto.randomUUID()}` });
  }
  if (eligible.length > 0) {
    const stamp = now.toISOString();
    // The rows exist before anything is sent: a result that arrives early finds them, and a crash leaves a visible queued call.
    await repository.insertCalls(eligible.map(({ customer, requestId }) => ({
      ...baseCall(stamp), id: `vcl_${crypto.randomUUID()}`, agent_id: row.id, customer_id: customer.id, direction: "placed" as const,
      phone: normalizePhone(customer.phone)!.phone, request_id: requestId, status: "queued" as const, requested_by: input.requestedBy, requested_at: stamp,
      requested_language: input.language?.code ?? null, request_note: input.note,
    })));
    const handlers = provider.usesHandlers?.(providerAgent(row, {})) ? await repository.handlersFor(eligible.map((entry) => entry.customer.id)) : new Map();
    const items: DispatchItem[] = eligible.map(({ customer, requestId }) => ({ requestId, customer, handler: handlers.get(customer.id) ?? null, note: input.note, language: input.language }));
    const failures = await dispatch(env, repository, row, provider, items, false);
    for (const { customer, requestId } of eligible) {
      const failure = failures.get(requestId);
      results.set(customer.id, failure ? { customerId: customer.id, status: "failed", reason: failure } : { customerId: customer.id, status: "queued" });
    }
  }
  const ordered = ids.map((id) => results.get(id)!);
  const count = (status: CallRequestResult["status"]) => ordered.filter((result) => result.status === status).length;
  await recordActivity(source, {
    actor: { type: "admin", id: input.requestedBy, name: input.requestedBy === "local" ? "Local admin" : input.requestedBy }, channel: "admin", category: "voice", action: "call_requested",
    target: { type: "agent", id: row.id, label: row.name },
    details: { agent: row.name, requested: ordered.length, queued: count("queued"), skipped: count("skipped"), failed: count("failed") },
  });
  return { agent: { id: row.id, name: row.name }, results: ordered };
}

/** A clearly marked test: one call to the number the administrator typed, not tied to a customer. */
export async function sendTestCall(
  env: Env, source: ActivitySource, input: { agentId: string; phone: string; requestedBy: string }, now = new Date(),
): Promise<{ callId: string; status: "queued" | "failed"; reason?: string }> {
  const { row, provider } = await loadCallableAgent(env, input.agentId);
  if (!provider.supportsTest) throw new ApiError(409, "INVALID_STATE", "This provider does not support test calls");
  const phone = normalizePhone(input.phone);
  if (!phone) throw invalid("Enter a valid phone number for the test call");
  const repository = createVoiceRepository(env.DB);
  const requestId = `vrq_${crypto.randomUUID()}`;
  const callId = `vcl_${crypto.randomUUID()}`;
  const stamp = now.toISOString();
  await repository.insertCall({
    ...baseCall(stamp), id: callId, agent_id: row.id, customer_id: null, direction: "placed", phone: phone.phone, request_id: requestId,
    status: "queued", requested_by: `test:${input.requestedBy}`, requested_at: stamp,
  });
  const failures = await dispatch(env, repository, row, provider,
    [{ requestId, customer: { id: "cus_linekeep_test", name: "Linekeep test", phone: phone.phone }, handler: { name: "Linekeep test", phone: "" }, note: "Linekeep test call", language: null }], true);
  const failure = failures.get(requestId);
  await recordActivity(source, {
    actor: { type: "admin", id: input.requestedBy, name: input.requestedBy === "local" ? "Local admin" : input.requestedBy }, channel: "admin", category: "voice", action: "call_requested",
    target: { type: "agent", id: row.id, label: row.name }, details: { agent: row.name, requested: 1, queued: failure ? 0 : 1, skipped: 0, failed: failure ? 1 : 0, test: true },
  });
  return failure ? { callId, status: "failed", reason: failure } : { callId, status: "queued" };
}

// ---------------------------------------------------------------- results

/** A label such as "Interested" is safe to log; free text that could carry a number or a name is not. */
const labelPattern = /^[A-Za-z][A-Za-z _-]{0,39}$/;

export async function ingestResults(
  env: Env, source: ActivitySource, agent: AgentRow, results: NormalizedVoiceResult[],
  deps: { after: (work: Promise<unknown>) => Promise<void>; /** WhatsApp is switched on in Config. */ whatsapp: boolean },
  now = new Date(),
): Promise<{ accepted: number; duplicate: number }> {
  const after = deps.after;
  const repository = createVoiceRepository(env.DB);
  const customers = createCustomerRepository(env.DB);
  const events: ActivityEvent[] = [];
  const stamp = now.toISOString();
  let duplicate = 0;
  for (const result of results) {
    let existing = await repository.findForResult(agent.id, result.externalCallId, result.requestId);
    let requestId = result.requestId;
    let customerId = existing?.customer_id ?? null;
    if (existing?.external_call_id && result.externalCallId && existing.external_call_id !== result.externalCallId) {
      // The vendor started another call for the same request: keep this one as its own call for the same customer.
      existing = null;
      requestId = null;
    } else if (existing && existing.external_call_id && existing.external_call_id === result.externalCallId) duplicate++;
    const phone = result.phone ? normalizePhone(result.phone) : null;
    if (!customerId && phone) customerId = (await customers.matchByPhoneKeys([phone.phoneKey])).get(phone.phoneKey)?.id ?? null;
    if (!customerId && phone && result.direction === "received" && agent.create_customers === 1) {
      const created = await createInboundCustomer(env, customers, phone.phone, result.name, events, after);
      customerId = created;
    }
    const previous = existing?.status ?? null;
    const status: VoiceCallStatus = existing && rank(existing.status) > rank(result.status) ? existing.status : result.status;
    const row: CallRow = existing
      ? {
        ...existing, customer_id: customerId ?? existing.customer_id, phone: existing.phone ?? phone?.phone ?? null,
        external_call_id: existing.external_call_id ?? result.externalCallId, status,
        started_at: result.startedAt ?? existing.started_at, duration_seconds: result.durationSeconds ?? existing.duration_seconds,
        summary: result.summary ?? existing.summary, outcome: result.outcome ?? existing.outcome, language: result.language ?? existing.language, sentiment: result.sentiment ?? existing.sentiment,
        extracted: Object.keys(result.extracted).length > 0 ? JSON.stringify(result.extracted) : existing.extracted,
        qa_score: result.qaScore ?? existing.qa_score,
        transcript: agent.store_transcripts === 1 ? result.transcript ?? existing.transcript : existing.transcript,
        recording_url: result.recordingUrl ?? existing.recording_url,
        error_code: null, updated_at: stamp,
      }
      : {
        ...baseCall(stamp), id: `vcl_${crypto.randomUUID()}`, agent_id: agent.id, customer_id: customerId, direction: result.direction, phone: phone?.phone ?? null,
        request_id: requestId, external_call_id: result.externalCallId, status, requested_by: null, requested_at: result.startedAt ?? stamp,
        started_at: result.startedAt, duration_seconds: result.durationSeconds, summary: result.summary, outcome: result.outcome, language: result.language, sentiment: result.sentiment,
        extracted: Object.keys(result.extracted).length > 0 ? JSON.stringify(result.extracted) : null, qa_score: result.qaScore,
        transcript: agent.store_transcripts === 1 ? result.transcript : null, recording_url: result.recordingUrl,
      };
    const saved = await persistCall(repository, agent.id, row, existing !== null);
    if (terminal.has(saved.status) && (previous === null || !terminal.has(previous)) && saved.status !== "other") {
      events.push({
        actor: { type: "system" }, channel: "system", category: "voice", action: "call_completed",
        target: saved.customer_id ? { type: "customer", id: saved.customer_id } : { type: "agent", id: agent.id, label: agent.name },
        details: { agent: agent.name, status: saved.status, ...(saved.outcome && labelPattern.test(saved.outcome) ? { outcome: saved.outcome } : {}) },
      });
    }
    if (agent.store_recordings === 1 && saved.recording_url && !saved.recording_key) await after(copyRecording(env, saved.id));
    await runFollowUp(env, repository, agent, saved, { whatsapp: deps.whatsapp, after, events, now });
  }
  await repository.touchResult(agent.id, stamp);
  await recordActivityBatch(source, events);
  return { accepted: results.length, duplicate };
}

/** Saves the merged call. A concurrent delivery that inserted the same call first turns this insert into an update of that row. */
async function persistCall(repository: VoiceRepository, agentId: string, row: CallRow, update: boolean): Promise<CallRow> {
  if (update) {
    await repository.saveCall(row);
    return row;
  }
  try {
    await repository.insertCall(row);
    return row;
  } catch (error) {
    if (!(error instanceof Error && error.message.includes("UNIQUE constraint failed"))) throw error;
    const winner = await repository.findForResult(agentId, row.external_call_id, row.request_id);
    if (!winner) throw error;
    const merged: CallRow = { ...row, id: winner.id, requested_at: winner.requested_at, requested_by: winner.requested_by, created_at: winner.created_at, recording_key: winner.recording_key };
    await repository.saveCall(merged);
    return merged;
  }
}

/** An unknown number that called in becomes a customer, like an unknown WhatsApp sender: the default handler gets it when one is set. */
async function createInboundCustomer(
  env: Env, customers: ReturnType<typeof createCustomerRepository>, phone: string, name: string | null,
  events: ActivityEvent[], after: (work: Promise<unknown>) => Promise<void>,
): Promise<string | null> {
  const handlerId = (await env.DB.prepare("SELECT value FROM app_settings WHERE key = ?").bind(defaultHandlerKey).first<{ value: string }>())?.value;
  const draft = { name: name ?? phone, phone, source: "ai_call" };
  try {
    let created;
    try {
      created = await customers.createCustomer(handlerId ? { ...draft, employeeIds: [handlerId] } : draft);
    } catch (error) {
      if (!(error instanceof CustomerAssignmentError)) throw error;
      created = await customers.createCustomer(draft);
    }
    const assignedTo = created.employees.find((employee) => employee.id === handlerId) ?? null;
    const target = { type: "customer" as const, id: created.id, label: created.name };
    events.push({ actor: { type: "system" }, channel: "system", category: "customer", action: "created", target, details: { source: "ai_call_inbound", ...(assignedTo ? { assigned: 1 } : {}) } });
    if (assignedTo) {
      events.push({ actor: { type: "system" }, channel: "system", category: "customer", action: "assigned", target, details: { employees: [assignedTo.name], auto: true, source: "default_handler" } });
      await after(notifyAssigned(env, created, [assignedTo.id]).catch(() => undefined));
    }
    return created.id;
  } catch (error) {
    if (!(error instanceof CustomerPhoneExistsError)) throw error;
    const key = normalizePhone(phone)!.phoneKey;
    return (await customers.matchByPhoneKeys([key])).get(key)?.id ?? null;
  }
}
