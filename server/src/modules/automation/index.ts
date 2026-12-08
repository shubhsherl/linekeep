import { Hono, type MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { recordActivity, requestActor } from "../../activity/record";
import type { AppBindings } from "../../app";
import {
  AutomationLimitError, automationRuleCreate, automationRuleUpdate, createAutomationRepository,
} from "../../data/automation";
import { createCustomerRepository } from "../../data/customers";
import type { Env } from "../../env";
import { notifyFollowup } from "../../push/notify";
import { requireFeature } from "../../settings/gate";

const ruleId = z.string().min(1).max(256);

/** Mount at /v1/admin. Rules live in the dashboard's Config tab; same convention as the WhatsApp auto-reply rules. */
export function createAdminAutomationRoutes(authorize: MiddlewareHandler<AppBindings>) {
  if (typeof authorize !== "function") throw new TypeError("Admin authorization is required");
  const routes = new Hono<AppBindings>();
  for (const path of ["/automation/rules", "/automation/rules/*"]) {
    routes.use(path, async (context, next) => {
      context.header("Cache-Control", "private, no-store");
      await next();
    }, authorize, requireFeature("customers"));
  }
  const changed = (context: Parameters<typeof requestActor>[0], change: "created" | "updated" | "deleted", id: string) =>
    recordActivity(context, { ...requestActor(context), category: "admin", action: "automation_rules_changed", details: { change, ruleId: id } });

  routes.get("/automation/rules", async (context) =>
    context.json({ requestId: context.get("requestId"), items: await createAutomationRepository(context.env.DB).listRules() }));

  routes.post("/automation/rules", async (context) => {
    try {
      const created = await createAutomationRepository(context.env.DB).createRule(automationRuleCreate.parse(await context.req.json()));
      await changed(context, "created", created.id);
      return context.json({ requestId: context.get("requestId"), rule: created }, 201);
    } catch (error) {
      if (error instanceof AutomationLimitError) {
        return context.json({ requestId: context.get("requestId"), error: { code: "LIMIT_REACHED", message: "Too many rules; delete one first" } }, 409);
      }
      throw error;
    }
  });

  routes.patch("/automation/rules/:ruleId", async (context) => {
    const id = ruleId.parse(context.req.param("ruleId"));
    const updated = await createAutomationRepository(context.env.DB).updateRule(id, automationRuleUpdate.parse(await context.req.json()));
    if (!updated) throw new HTTPException(404, { message: "Rule not found" });
    await changed(context, "updated", id);
    return context.json({ requestId: context.get("requestId"), rule: updated });
  });

  routes.delete("/automation/rules/:ruleId", async (context) => {
    const id = ruleId.parse(context.req.param("ruleId"));
    await createAutomationRepository(context.env.DB).deleteRule(id);
    await changed(context, "deleted", id);
    return context.json({ requestId: context.get("requestId"), status: "deleted" });
  });

  return routes;
}

/**
 * Runs every enabled rule; today only `interested_no_followup`. Few rules are expected, so no pagination over
 * them. Each true candidate is claimed against its cooldown before anything else happens, so a crash after the
 * claim at worst skips one notification rather than repeating it next tick.
 */
export async function evaluateAutomationRules(env: Env): Promise<void> {
  const automation = createAutomationRepository(env.DB);
  const customers = createCustomerRepository(env.DB);
  for (const rule of await automation.enabledRules()) {
    if (rule.ruleType !== "interested_no_followup") continue;
    const { afterHours } = rule.params as { afterHours: number };
    for (const candidate of await automation.interestedNoFollowupCandidates(afterHours)) {
      if (!(await automation.claim(rule.id, candidate.customerId, rule.cooldownHours))) continue;
      const handlers = await customers.handlersFor(candidate.customerId);
      const customer = { id: candidate.customerId, name: candidate.customerName };
      await notifyFollowup(env, handlers, customer, rule.note ?? "Follow up: marked interested, no contact since");
      await recordActivity({ env }, {
        actor: { type: "system" }, channel: "system", category: "automation", action: "rule_triggered",
        target: { type: "customer", id: candidate.customerId, label: candidate.customerName },
        details: { ruleId: rule.id, ruleName: rule.name },
      });
    }
  }
}
