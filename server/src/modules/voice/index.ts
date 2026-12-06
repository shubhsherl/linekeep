import { Hono, type Context, type MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { recordActivity, requestActor } from "../../activity/record";
import type { AppBindings } from "../../app";
import { createCustomerRepository } from "../../data/customers";
import { dayWindow } from "../../data/activity";
import { defer } from "../../http/defer";
import { ApiError } from "../../http/errors";
import { constantTimeEqual } from "../../security/web-crypto";
import { requireFeature } from "../../settings/gate";
import { getProvider, listProviders } from "../../voice/providers";
import { createVoiceRepository, type CallCursor } from "../../voice/repository";
import { encryptionReady, hashToken } from "../../voice/secrets";
import {
  callDto, createAgent, describeAgent, ingestResults, MAX_CALLS_PER_REQUEST, MAX_NOTE_LENGTH, removeAgent, requestCalls,
  RESULT_RATE_PER_MINUTE, rotateToken, sendTestCall, updateAgent,
} from "../../voice/service";
import { cleanText } from "../../voice/text";
import { followUpInput } from "../../voice/followup";
import { findVoiceLanguage, VOICE_LANGUAGES } from "../../voice/languages";
import { callStatuses, type NormalizedVoiceResult } from "../../voice/types";
import { serveStoredFile } from "../whatsapp/media";

const agentId = z.string().regex(/^vag_[0-9a-f-]{36}$/);
const callId = z.string().regex(/^vcl_[0-9a-f-]{36}$/);
const customerId = z.string().min(1).max(256);
const options = z.strictObject({ createCustomers: z.boolean(), storeTranscripts: z.boolean(), storeRecordings: z.boolean() }).partial();
const fieldValues = z.record(z.string().min(1).max(60), z.string().max(8000));
const secretValues = z.record(z.string().min(1).max(60), z.union([z.string().max(8000), z.null()]));
const agentCreate = z.strictObject({
  name: z.string().trim().min(1).max(80),
  provider: z.string().min(1).max(40),
  enabled: z.boolean().optional(),
  config: fieldValues.optional(),
  secrets: z.record(z.string().min(1).max(60), z.string().max(8000)).optional(),
  options: options.optional(),
  interestedFollowUp: followUpInput.optional(),
});
const agentUpdate = z.strictObject({
  name: z.string().trim().min(1).max(80).optional(),
  enabled: z.boolean().optional(),
  config: fieldValues.optional(),
  secrets: secretValues.optional(),
  options: options.optional(),
  interestedFollowUp: followUpInput.optional(),
}).refine((value) => Object.values(value).some((entry) => entry !== undefined));
const callsCreate = z.strictObject({
  agentId,
  customerIds: z.array(customerId).min(1).max(MAX_CALLS_PER_REQUEST),
  note: z.string().max(MAX_NOTE_LENGTH).optional(),
  language: z.string().max(40).nullable().optional(),
});
const testCreate = z.strictObject({ phone: z.string().min(1).max(64) });
const calendarDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
});
const listQuery = z.strictObject({
  agentId: agentId.optional(),
  customerId: customerId.optional(),
  status: z.enum(callStatuses).optional(),
  direction: z.enum(["placed", "received"]).optional(),
  from: calendarDate.optional(),
  to: calendarDate.optional(),
  cursor: z.string().min(1).max(512).optional(),
  limit: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(100)).optional(),
});

function queryValues(url: string) {
  const values: Record<string, string> = Object.create(null);
  for (const [key, value] of new URL(url).searchParams) {
    if (Object.hasOwn(values, key)) throw new HTTPException(400, { message: "Invalid query parameters" });
    values[key] = value;
  }
  for (const key of Object.keys(values)) if (values[key] === "") delete values[key];
  return values;
}

function encodeCursor(cursor: CallCursor): string {
  return btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(cursor)))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeCursor(encoded: string): CallCursor {
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(encoded)) throw new Error();
    const bytes = Uint8Array.from(atob(encoded.replaceAll("-", "+").replaceAll("_", "/")), (character) => character.charCodeAt(0));
    const parsed = z.strictObject({ at: z.string().max(40), id: z.string().max(80) }).parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    if (encodeCursor(parsed) !== encoded) throw new Error();
    return parsed;
  } catch {
    throw new HTTPException(400, { message: "Invalid pagination cursor" });
  }
}

/** Zod messages name fields and types, never the submitted values. */
function parseBody<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  throw new ApiError(400, "INVALID_REQUEST", `Invalid request: ${parsed.error.issues.map((issue) => [...issue.path, issue.message].join(": ")).slice(0, 3).join("; ")}`);
}

async function jsonBody(context: Context<AppBindings>): Promise<unknown> {
  try {
    return await context.req.json();
  } catch {
    throw new ApiError(400, "INVALID_REQUEST", "The request body must be valid JSON");
  }
}

const adminLabel = (context: Context<AppBindings>) => (context.get("adminId") ?? "local");
const agentTarget = (row: { id: string; name: string }) => ({ type: "agent" as const, id: row.id, label: row.name });
const originOf = (context: Context<AppBindings>) => new URL(context.req.url).origin;

/** Mount at /v1/admin; callers must supply the existing administrator guard. */
export function createAdminVoiceRoutes(authorize: MiddlewareHandler<AppBindings>) {
  if (typeof authorize !== "function") throw new TypeError("Admin authorization is required");
  const routes = new Hono<AppBindings>();
  for (const path of ["/voice/*", "/customers/:customerId/voice-calls"]) {
    routes.use(path, async (context, next) => {
      context.header("Cache-Control", "private, no-store");
      await next();
    }, authorize, requireFeature("customers"));
  }

  routes.get("/voice/providers", (context) =>
    context.json({
      requestId: context.get("requestId"),
      encryptionReady: encryptionReady(context.env),
      languages: VOICE_LANGUAGES,
      providers: listProviders().map((provider) => ({
        id: provider.id, label: provider.label, description: provider.description, supportsTest: provider.supportsTest,
        setupSteps: provider.setupSteps,
        fields: provider.fields.map(({ key, label, help, placeholder, group, kind, secret, required, format, maxLength, default: initial }) =>
          ({ key, label, help, placeholder, group, kind, secret: secret === true, required: required === true, format, maxLength, default: initial })),
      })),
    }));

  routes.get("/voice/agents", async (context) => {
    const rows = await createVoiceRepository(context.env.DB).listAgents();
    const items = await Promise.all(rows.map((row) => describeAgent(context.env, row, originOf(context))));
    return context.json({ requestId: context.get("requestId"), items });
  });

  routes.post("/voice/agents", async (context) => {
    const input = parseBody(agentCreate, await jsonBody(context));
    const { row, token } = await createAgent(context.env, input);
    await recordActivity(context, { ...requestActor(context), category: "voice", action: "agent_created", target: agentTarget(row), details: { provider: row.provider, enabled: row.enabled === 1 } });
    // The token is in this response and nowhere else, ever.
    return context.json({ requestId: context.get("requestId"), agent: await describeAgent(context.env, row, originOf(context), token), token }, 201);
  });

  routes.patch("/voice/agents/:agentId", async (context) => {
    const id = agentId.safeParse(context.req.param("agentId"));
    if (!id.success) throw new ApiError(404, "NOT_FOUND", "Voice agent not found");
    const input = parseBody(agentUpdate, await jsonBody(context));
    const { row, fields } = await updateAgent(context.env, id.data, input);
    await recordActivity(context, { ...requestActor(context), category: "voice", action: "agent_updated", target: agentTarget(row), details: { fields, enabled: row.enabled === 1 } });
    return context.json({ requestId: context.get("requestId"), agent: await describeAgent(context.env, row, originOf(context)) });
  });

  routes.delete("/voice/agents/:agentId", async (context) => {
    const id = agentId.safeParse(context.req.param("agentId"));
    if (!id.success) throw new ApiError(404, "NOT_FOUND", "Voice agent not found");
    const { row, mode } = await removeAgent(context.env, id.data);
    await recordActivity(context, { ...requestActor(context), category: "voice", action: "agent_deleted", target: agentTarget(row), details: { provider: row.provider } });
    return context.json({ requestId: context.get("requestId"), status: mode });
  });

  routes.post("/voice/agents/:agentId/rotate-token", async (context) => {
    const id = agentId.safeParse(context.req.param("agentId"));
    if (!id.success) throw new ApiError(404, "NOT_FOUND", "Voice agent not found");
    const { row, token } = await rotateToken(context.env, id.data);
    await recordActivity(context, { ...requestActor(context), category: "voice", action: "token_rotated", target: agentTarget(row) });
    return context.json({ requestId: context.get("requestId"), agent: await describeAgent(context.env, row, originOf(context), token), token });
  });

  routes.post("/voice/agents/:agentId/test", async (context) => {
    const id = agentId.safeParse(context.req.param("agentId"));
    if (!id.success) throw new ApiError(404, "NOT_FOUND", "Voice agent not found");
    const input = parseBody(testCreate, await jsonBody(context));
    const result = await sendTestCall(context.env, context, { agentId: id.data, phone: input.phone, requestedBy: adminLabel(context) });
    return context.json({ requestId: context.get("requestId"), ...result });
  });

  routes.post("/voice/calls", async (context) => {
    const input = parseBody(callsCreate, await jsonBody(context));
    // Empty or absent keeps the vendor's default; anything else must be one of the supported languages (code or English name).
    const asked = input.language?.trim() ?? "";
    const language = asked ? findVoiceLanguage(asked) : null;
    if (asked && !language) throw new ApiError(400, "invalid_language", "Choose one of the supported languages");
    const result = await requestCalls(context.env, context, {
      agentId: input.agentId, customerIds: input.customerIds, note: cleanText(input.note, MAX_NOTE_LENGTH, true), language: language ?? null,
      requestedBy: adminLabel(context),
    });
    return context.json({ requestId: context.get("requestId"), agent: result.agent, results: result.results });
  });

  routes.get("/voice/calls", async (context) => {
    const { cursor, limit, from, to, ...filter } = parseBody(listQuery, queryValues(context.req.url));
    const { start, end } = dayWindow(from, to);
    const page = await createVoiceRepository(context.env.DB).listCalls({ ...filter, start, end }, { cursor: cursor ? decodeCursor(cursor) : undefined, limit: limit ?? 25 });
    return context.json({ requestId: context.get("requestId"), items: page.items.map(callDto), nextCursor: page.nextCursor ? encodeCursor(page.nextCursor) : null });
  });

  routes.get("/voice/calls/:callId", async (context) => {
    const id = callId.safeParse(context.req.param("callId"));
    const row = id.success ? await createVoiceRepository(context.env.DB).getCall(id.data) : null;
    if (!row) throw new ApiError(404, "NOT_FOUND", "AI call not found");
    return context.json({ requestId: context.get("requestId"), call: { ...callDto(row), transcript: row.transcript } });
  });

  routes.get("/voice/calls/:callId/recording", async (context) => {
    const id = callId.safeParse(context.req.param("callId"));
    const row = id.success ? await createVoiceRepository(context.env.DB).getCall(id.data) : null;
    if (!row) throw new ApiError(404, "NOT_FOUND", "AI call not found");
    if (row.recording_key) return serveStoredFile(context.env, context.req.raw, { key: row.recording_key, mimeType: null, fileName: `ai-call-${row.id}` });
    // Not copied into Linekeep: the vendor's own link, which the vendor may let expire. Never a redirect.
    if (row.recording_url?.startsWith("https://")) return context.json({ requestId: context.get("requestId"), stored: false, url: row.recording_url, mayExpire: true });
    throw new ApiError(404, "NOT_FOUND", "This call has no recording");
  });

  routes.get("/customers/:customerId/voice-calls", async (context) => {
    const id = customerId.parse(context.req.param("customerId"));
    if (!(await createCustomerRepository(context.env.DB).getCustomer(id))) throw new HTTPException(404, { message: "Customer not found" });
    const { cursor, limit } = parseBody(z.strictObject({ cursor: z.string().min(1).max(512).optional(), limit: listQuery.shape.limit }), queryValues(context.req.url));
    const page = await createVoiceRepository(context.env.DB).listCalls({ customerId: id }, { cursor: cursor ? decodeCursor(cursor) : undefined, limit: limit ?? 10 });
    return context.json({ requestId: context.get("requestId"), items: page.items.map(callDto), nextCursor: page.nextCursor ? encodeCursor(page.nextCursor) : null });
  });

  return routes;
}

const MAX_RESULT_ITEMS = 25;

function presentedToken(context: Context<AppBindings>): string {
  const bearer = context.req.header("Authorization")?.match(/^Bearer ([^\s]+)$/i)?.[1];
  const token = bearer ?? context.req.header("X-Linekeep-Token")?.trim() ?? "";
  return token.length <= 200 ? token : "";
}

/**
 * Mount at /v1/webhooks BEFORE the WhatsApp routes (their feature gate would otherwise answer first). Outside Cloudflare
 * Access: the agent's own token is the credential. An unknown agent, a wrong token, a disabled agent and a deleted agent all
 * answer the same 401, after the same work.
 */
export function createVoiceWebhookRoutes() {
  const routes = new Hono<AppBindings>();
  routes.post("/voice/:agentId", async (context) => {
    const unauthorized = () => new ApiError(401, "UNAUTHORIZED", "Authentication required");
    const id = context.req.param("agentId");
    const repository = createVoiceRepository(context.env.DB);
    const row = /^vag_[0-9a-f-]{36}$/.test(id) ? await repository.getAgent(id) : null;
    const presented = await hashToken(presentedToken(context));
    const matches = constantTimeEqual(presented, row?.token_hash ?? "0".repeat(64));
    if (!row || !matches || row.enabled !== 1 || row.archived_at) throw unauthorized();
    if (!context.get("features")?.customers) throw new ApiError(404, "feature_disabled", "This feature is turned off. An administrator can turn it on in Config.");
    const verdict = await repository.hitRate(row.id, RESULT_RATE_PER_MINUTE, Date.now());
    if (!verdict.allowed) throw new ApiError(429, "rate_limited", "Too many results; retry shortly", { "Retry-After": String(verdict.retryAfterSeconds) });
    const provider = getProvider(row.provider);
    if (!provider) throw new ApiError(409, "INVALID_STATE", "This agent's provider is no longer available");
    let payload: unknown;
    try {
      payload = JSON.parse(await context.req.text());
    } catch {
      throw new ApiError(400, "INVALID_REQUEST", "The request body must be valid JSON");
    }
    const bodies = Array.isArray(payload) ? payload : [payload];
    if (bodies.length === 0 || bodies.length > MAX_RESULT_ITEMS) throw new ApiError(400, "INVALID_REQUEST", `Send one result or an array of 1 to ${MAX_RESULT_ITEMS}`);
    const config = (() => { try { return JSON.parse(row.config) as Record<string, string>; } catch { return {}; } })();
    const results: NormalizedVoiceResult[] = [];
    for (const [index, body] of bodies.entries()) {
      const prefix = Array.isArray(payload) ? `Result ${index + 1}: ` : "";
      if (body === null || typeof body !== "object" || Array.isArray(body)) throw new ApiError(400, "INVALID_REQUEST", `${prefix}each result must be a JSON object`);
      const parsed = provider.parseResult({ id: row.id, name: row.name, config, secrets: {} }, body);
      if (!parsed.ok) throw new ApiError(400, "INVALID_REQUEST", `${prefix}${parsed.field} ${parsed.reason}`);
      results.push(parsed.result);
    }
    const outcome = await ingestResults(context.env, context, row, results, {
      after: (work) => defer(context, work), whatsapp: context.get("features")?.whatsapp === true,
    });
    return context.json({ requestId: context.get("requestId"), ...outcome });
  });
  return routes;
}
