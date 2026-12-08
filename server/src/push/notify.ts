import { createNotificationsRepository } from "../data/notifications";
import { createPushRepository } from "../data/push";
import type { Env } from "../env";
import { pushAccount, sendPush, type PushData } from "./fcm";

/** Writes the device/web feed row(s) behind a push; never throws, so a failure here must not fail the push or the action behind it. */
async function persistNotifications(env: Env, employeeIds: string[], data: PushData): Promise<void> {
  try {
    await createNotificationsRepository(env.DB).insertMany(employeeIds, data);
  } catch {
    // best effort
  }
}
/** Sends a push to every phone of these employees. Never throws: a failed notification must not fail the action behind it. */
export async function pushToEmployees(env: Env, employeeIds: string[], data: PushData): Promise<void> {
  try {
    const account = pushAccount(env);
    if (!account || employeeIds.length === 0) return;
    const repository = createPushRepository(env.DB);
    const tokens = await repository.tokensFor(employeeIds);
    await Promise.all(tokens.map(async (token) => {
      if ((await sendPush(account, token, data)) === "invalid-token") await repository.deleteToken(token);
    }));
  } catch {
    // Push is best effort.
  }
}

/** Customer messages: the customer's assigned employees (and managers of those who opted in). The text is only the customer's name, never the message. */
export async function notifyNewMessage(env: Env, customerId: string): Promise<void> {
  try {
    const customer = await env.DB.prepare("SELECT name FROM customers WHERE id = ? AND archived_at IS NULL").bind(customerId).first<{ name: string }>();
    if (!customer) return;
    const handlers = await env.DB.prepare("SELECT employee_id FROM customer_employees WHERE customer_id = ?").bind(customerId).all<{ employee_id: string }>();
    // A manager who asked for it (notify_team_messages) also hears about their reports' customers.
    const managers = await env.DB.prepare(
      `SELECT DISTINCT m.id FROM customer_employees ce
        JOIN employees e ON e.id = ce.employee_id AND e.active = 1
        JOIN employees m ON m.id = e.manager_id AND m.active = 1 AND m.role = 'manager' AND m.notify_team_messages = 1
        WHERE ce.customer_id = ?`,
    ).bind(customerId).all<{ id: string }>();
    const employeeIds = [...handlers.results.map((row) => row.employee_id), ...managers.results.map((row) => row.id)];
    const data: PushData = { type: "message", customerId, customerName: customer.name, title: "New WhatsApp message", body: customer.name };
    await persistNotifications(env, employeeIds, data);
    await pushToEmployees(env, employeeIds, data);
  } catch {
    // best effort
  }
}

/** Newly assigned employees only; removing someone never notifies. */
export async function notifyAssigned(env: Env, customer: { id: string; name: string }, employeeIds: string[]): Promise<void> {
  const data: PushData = {
    type: "assigned", customerId: customer.id, customerName: customer.name, title: "New customer assigned", body: customer.name,
  };
  await persistNotifications(env, employeeIds, data);
  await pushToEmployees(env, employeeIds, data);
}

/** A scheduled "remind the handler" action, or the `interested_no_followup` automation rule. */
export async function notifyFollowup(env: Env, employeeIds: string[], customer: { id: string; name: string }, note: string): Promise<void> {
  const data: PushData = { type: "followup", customerId: customer.id, customerName: customer.name, title: "Follow up needed", body: note };
  await persistNotifications(env, employeeIds, data);
  await pushToEmployees(env, employeeIds, data);
}

/**
 * Bulk import: one push per employee however many customers they received (the newest app notification replaces an older one for
 * the same customer, so one per customer would bury the phone). A single customer is announced like a normal assignment; several
 * as a count, opening the first of them. `maxFetches` bounds the calls to Google so the request stays under the platform's
 * subrequest limit (one is reserved for the access token); employees past the budget simply are not notified.
 */
export async function notifyBulkAssigned(
  env: Env, groups: { employeeId: string; customers: { id: string; name: string }[] }[], maxFetches: number,
): Promise<void> {
  const dataFor = (group: { customers: { id: string; name: string }[] }): PushData | null => {
    const first = group.customers[0];
    if (!first) return null;
    const many = group.customers.length > 1;
    return {
      type: "assigned", customerId: first.id, customerName: first.name,
      title: many ? "New customers assigned" : "New customer assigned",
      body: many ? `${group.customers.length} new customers` : first.name,
    };
  };
  await Promise.all(groups.map(async (group) => {
    const data = dataFor(group);
    if (data) await persistNotifications(env, [group.employeeId], data);
  }));
  try {
    const account = pushAccount(env);
    let budget = maxFetches - 1;
    if (!account || budget <= 0) return;
    const repository = createPushRepository(env.DB);
    for (const group of groups) {
      const data = dataFor(group);
      if (!data || budget <= 0) continue;
      const tokens = (await repository.tokensFor([group.employeeId])).slice(0, budget);
      budget -= tokens.length;
      await Promise.all(tokens.map(async (token) => {
        if ((await sendPush(account, token, data)) === "invalid-token") await repository.deleteToken(token);
      }));
    }
  } catch {
    // Push is best effort.
  }
}
