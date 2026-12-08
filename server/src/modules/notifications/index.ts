import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { createNotificationsRepository, type NotificationCursor } from "../../data/notifications";
import { deviceAccess, type DeviceBindings, type EmployeeAccess } from "../identity";

const notificationId = z.string().min(1).max(256);

function encodeCursor(cursor: NotificationCursor): string {
  return btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(cursor)))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeCursor(encoded: string): NotificationCursor {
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
  cursor: z.string().min(1).max(512).optional(),
  limit: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(100)).optional(),
});

function queryValues(url: string): Record<string, string> {
  const values: Record<string, string> = Object.create(null);
  for (const [key, value] of new URL(url).searchParams) {
    if (Object.hasOwn(values, key)) throw new HTTPException(400, { message: "Invalid query parameters" });
    if (value !== "") values[key] = value;
  }
  return values;
}

/**
 * Mount at /v1/device and /v1/web: the device/web feed behind push notifications, scoped strictly to the caller's
 * own `employeeId`. Unlike customers or WhatsApp scope, this is personal even for a manager: never another
 * employee's notifications.
 */
export function createDeviceNotificationsRoutes(access: EmployeeAccess = deviceAccess) {
  const routes = new Hono<DeviceBindings>();

  routes.get("/notifications", access.authorize, async (context) => {
    context.header("Cache-Control", "no-store");
    const { cursor, limit } = listQuery.parse(queryValues(context.req.url));
    const page = await createNotificationsRepository(context.env.DB).list(context.get("device").employeeId, {
      cursor: cursor ? decodeCursor(cursor) : undefined, limit: limit ?? 25,
    });
    return context.json({ requestId: context.get("requestId"), items: page.items, nextCursor: page.nextCursor ? encodeCursor(page.nextCursor) : null });
  });

  routes.get("/notifications/unread-count", access.authorize, async (context) => {
    context.header("Cache-Control", "no-store");
    const count = await createNotificationsRepository(context.env.DB).unreadCount(context.get("device").employeeId);
    return context.json({ requestId: context.get("requestId"), count });
  });

  // Idempotent: reading someone else's id answers 404, same as an unknown one.
  routes.post("/notifications/:id/read", access.authorize, async (context) => {
    const id = notificationId.parse(context.req.param("id"));
    const ok = await createNotificationsRepository(context.env.DB).markRead(context.get("device").employeeId, id);
    if (!ok) throw new HTTPException(404, { message: "Notification not found" });
    return context.json({ requestId: context.get("requestId"), status: "read" });
  });

  routes.post("/notifications/read-all", access.authorize, async (context) => {
    const updated = await createNotificationsRepository(context.env.DB).markAllRead(context.get("device").employeeId);
    return context.json({ requestId: context.get("requestId"), updated });
  });

  return routes;
}
