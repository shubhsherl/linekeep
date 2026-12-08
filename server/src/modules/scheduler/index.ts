import { Hono, type Context, type MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { recordActivity, requestActor } from "../../activity/record";
import type { AppBindings } from "../../app";
import { createCustomerRepository } from "../../data/customers";
import {
  aiCallActionPayload, createSchedulerRepository, notifyEmployeeActionPayload, scheduledActionCreate,
  scheduledActionStatuses, scheduledActionTypes, whatsappTemplateActionPayload,
  type ScheduledActionCursor, type ScheduledActionType,
} from "../../data/scheduler";
import type { Env } from "../../env";
import { ApiError } from "../../http/errors";
import { notifyFollowup } from "../../push/notify";
import { requireFeature } from "../../settings/gate";
import { findVoiceLanguage } from "../../voice/languages";
import { getProvider } from "../../voice/providers";
import { createVoiceRepository } from "../../voice/repository";
import { requestCalls } from "../../voice/service";
import { sendToCustomer } from "../whatsapp/send";

/** Bounds the subrequests one cron tick makes (whatsapp/ai_call each cost roughly one external fetch). */
const DUE_BATCH_LIMIT = 20;
const MAX_PAGE = 100;

function queryValues(url: string): Record<string, string> {
  const values: Record<string, string> = Object.create(null);
  for (const [key, value] of new URL(url).searchParams) {
    if (Object.hasOwn(values, key)) throw new HTTPException(400, { message: "Invalid query parameters" });
    if (value !== "") values[key] = value;
  }
  return values;
}

function encodeCursor(cursor: ScheduledActionCursor): string {
  return btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(cursor)))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeCursor(encoded: string): ScheduledActionCursor {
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

const listQuery = z.strictObject({
  status: z.enum(scheduledActionStatuses).optional(),
  actionType: z.enum(scheduledActionTypes).optional(),
  customerId: z.string().min(1).max(256).optional(),
  from: z.string().min(1).max(40).optional(),
  to: z.string().min(1).max(40).optional(),
  cursor: z.string().min(1).max(512).optional(),
  limit: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(MAX_PAGE)).optional(),
});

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

/** Exists, not archived, its provider available and switched on - everything `requestCalls` itself needs later. */
async function readyAgent(env: Env, agentId: string): Promise<boolean> {
  const row = await createVoiceRepository(env.DB).getAgent(agentId);
  return row !== null && row.archived_at === null && row.enabled === 1 && getProvider(row.provider) !== undefined;
}

/** Mount at /v1/admin; callers must supply the existing administrator guard. */
export function createAdminSchedulerRoutes(authorize: MiddlewareHandler<AppBindings>) {
  if (typeof authorize !== "function") throw new TypeError("Admin authorization is required");
  const routes = new Hono<AppBindings>();
  routes.use("/scheduler/*", async (context, next) => {
    context.header("Cache-Control", "private, no-store");
    await next();
  }, authorize, requireFeature("customers"));

  routes.post("/scheduler/actions", async (context) => {
    const input = parseBody(scheduledActionCreate, await jsonBody(context));
    if (input.actionType === "ai_call") {
      if (!(await readyAgent(context.env, input.payload.agentId))) throw new ApiError(400, "agent_not_found", "Choose a ready voice agent");
      const asked = input.payload.language?.trim();
      if (asked && !findVoiceLanguage(asked)) throw new ApiError(400, "invalid_language", "Choose one of the supported languages");
    }
    const customers = createCustomerRepository(context.env.DB);
    const ids = [...new Set(input.customerIds)];
    const skipped: { customerId: string; reason: "customer_not_found" }[] = [];
    const eligible: string[] = [];
    for (const id of ids) {
      if (await customers.getCustomer(id)) eligible.push(id); else skipped.push({ customerId: id, reason: "customer_not_found" });
    }
    let created = 0;
    if (eligible.length > 0) {
      await createSchedulerRepository(context.env.DB).insertMany(
        eligible, { actionType: input.actionType, runAt: input.runAt, payload: input.payload, note: input.note }, context.get("adminId") ?? null,
      );
      created = eligible.length;
      await recordActivity(context, { ...requestActor(context), category: "scheduler", action: "created", details: { actionType: input.actionType, count: created } });
    }
    return context.json({ requestId: context.get("requestId"), created, skipped });
  });

  routes.get("/scheduler/actions", async (context) => {
    const { cursor, limit, ...filter } = parseBody(listQuery, queryValues(context.req.url));
    const page = await createSchedulerRepository(context.env.DB).list(filter, { cursor: cursor ? decodeCursor(cursor) : undefined, limit: limit ?? 25 });
    return context.json({ requestId: context.get("requestId"), items: page.items, nextCursor: page.nextCursor ? encodeCursor(page.nextCursor) : null });
  });

  routes.post("/scheduler/actions/:id/cancel", async (context) => {
    const outcome = await createSchedulerRepository(context.env.DB).cancel(context.req.param("id"));
    if (outcome === "not_found") throw new ApiError(404, "NOT_FOUND", "Scheduled action not found");
    if (outcome === "not_pending") throw new ApiError(409, "INVALID_STATE", "Only a pending action can be canceled");
    return context.json({ requestId: context.get("requestId"), status: "canceled" });
  });

  return routes;
}

/**
 * Runs due scheduled actions, oldest first, up to `DUE_BATCH_LIMIT` per tick. Each row is claimed (moved to
 * 'running') before it is acted on, and any thrown error - a vendor failure, a missing agent, a reassigned
 * customer - is caught per row so one bad row never stops the rest, and never leaves a row stuck 'pending'.
 */
export async function processDueScheduledActions(env: Env): Promise<void> {
  const scheduler = createSchedulerRepository(env.DB);
  const customers = createCustomerRepository(env.DB);
  const due = await scheduler.claimDue(DUE_BATCH_LIMIT);
  for (const action of due) {
    try {
      if (action.actionType === "whatsapp_template") {
        const customer = await customers.getCustomer(action.customerId);
        if (!customer) throw new Error("customer_not_found");
        const payload = whatsappTemplateActionPayload.parse(action.payload);
        await sendToCustomer(env, customer, { clientMessageId: action.id.slice(4), type: "template", template: payload.template }, null);
        await scheduler.markDone(action.id);
      } else if (action.actionType === "ai_call") {
        const payload = aiCallActionPayload.parse(action.payload);
        const asked = payload.language?.trim();
        const language = asked ? findVoiceLanguage(asked) ?? null : null;
        const result = await requestCalls(env, { env }, {
          agentId: payload.agentId, customerIds: [action.customerId], note: payload.note ?? null, language, requestedBy: "scheduler",
        });
        const outcome = result.results[0];
        if (outcome?.status === "queued") await scheduler.markDone(action.id);
        else await scheduler.markFailed(action.id, outcome?.reason ?? "failed");
      } else {
        const customer = await customers.getCustomer(action.customerId);
        if (!customer) throw new Error("customer_not_found");
        const handlers = await customers.handlersFor(action.customerId);
        if (handlers.length === 0) {
          await scheduler.markFailed(action.id, "unassigned");
        } else {
          const payload = notifyEmployeeActionPayload.parse(action.payload);
          await notifyFollowup(env, handlers, customer, payload.note ?? action.note ?? "Follow up requested");
          await scheduler.markDone(action.id);
        }
      }
    } catch (error) {
      await scheduler.markFailed(action.id, error instanceof Error ? error.message : String(error));
    }
  }
}
