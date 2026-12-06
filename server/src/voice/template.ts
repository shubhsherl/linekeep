/** Placeholders an administrator may use in the request body of a generic webhook agent. */
export const bodyPlaceholders = [
  "customer.name", "customer.phone", "customer.id", "request.id", "handler.name", "handler.phone", "note", "language", "language.code",
] as const;
export type BodyPlaceholder = (typeof bodyPlaceholders)[number];

const placeholderPattern = /\{\{\s*([A-Za-z.]+)\s*\}\}/g;
export const MAX_TEMPLATE_LENGTH = 6000;
const MAX_DEPTH = 8;

export type TemplateCheck = { ok: true; value: unknown; uses: Set<string> } | { ok: false; reason: string };

/** Parses the JSON body template and checks every placeholder in it. */
export function parseBodyTemplate(text: string): TemplateCheck {
  if (text.length > MAX_TEMPLATE_LENGTH) return { ok: false, reason: `is longer than ${MAX_TEMPLATE_LENGTH} characters` };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, reason: "is not valid JSON" };
  }
  if (value === null || typeof value !== "object") return { ok: false, reason: "must be a JSON object or array" };
  const uses = new Set<string>();
  const found: { unknown?: string; tooDeep?: boolean } = {};
  const walk = (node: unknown, depth: number): void => {
    if (depth > MAX_DEPTH) { found.tooDeep = true; return; }
    if (typeof node === "string") {
      for (const match of node.matchAll(placeholderPattern)) {
        if ((bodyPlaceholders as readonly string[]).includes(match[1])) uses.add(match[1]);
        else found.unknown ??= match[1];
      }
    } else if (Array.isArray(node)) node.forEach((entry) => walk(entry, depth + 1));
    else if (node !== null && typeof node === "object") Object.values(node).forEach((entry) => walk(entry, depth + 1));
  };
  walk(value, 0);
  if (found.tooDeep) return { ok: false, reason: "is nested too deeply" };
  // The name is a short placeholder-shaped token from the administrator's own template, never customer data.
  if (found.unknown) return { ok: false, reason: `uses an unknown placeholder {{${found.unknown.slice(0, 40)}}}` };
  return { ok: true, value, uses };
}

/** Fills the placeholders of string values (keys are left alone); a missing value becomes empty text. */
export function renderTemplate(template: unknown, values: Partial<Record<BodyPlaceholder, string>>): unknown {
  if (typeof template === "string") {
    return template.replace(placeholderPattern, (_, name: string) => (Object.hasOwn(values, name) ? values[name as BodyPlaceholder] ?? "" : ""));
  }
  if (Array.isArray(template)) return template.map((entry) => renderTemplate(entry, values));
  if (template !== null && typeof template === "object") {
    return Object.fromEntries(Object.entries(template).map(([key, entry]) => [key, renderTemplate(entry, values)]));
  }
  return template;
}
