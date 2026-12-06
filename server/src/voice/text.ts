/** Control characters, bidirectional overrides and zero-width characters, which have no place in stored call text. */
// eslint-disable-next-line no-control-regex
const unsafe = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

/** Strips unsafe characters and cuts to `max` characters. Newlines and tabs survive only with `multiline`. */
export function cleanText(value: unknown, max: number, multiline = false): string | null {
  if (typeof value !== "string") return null;
  let text = value.replace(/\r\n?/g, "\n").replace(unsafe, "");
  if (!multiline) text = text.replace(/[\n\t]+/g, " ");
  text = text.trim();
  if (text === "") return null;
  if (text.length > max) {
    text = text.slice(0, max);
    // Never end on half a surrogate pair.
    if (/[\ud800-\udbff]$/.test(text)) text = text.slice(0, -1);
  }
  return text;
}

/** `a.b.c` and `items[0].id` style paths. Segments that could reach an object's prototype are refused. */
export const pathPattern = /^[A-Za-z0-9_-]{1,60}(?:\.[A-Za-z0-9_-]{1,60}|\[\d{1,3}\]){0,8}$/;
const forbiddenSegments = new Set(["__proto__", "prototype", "constructor"]);

export function isValidPath(path: string): boolean {
  return pathPattern.test(path) && !path.split(/[.[\]]+/).some((segment) => forbiddenSegments.has(segment));
}

/** Reads `path` from parsed JSON. Only own properties are followed; anything missing is undefined. */
export function readPath(source: unknown, path: string): unknown {
  if (!isValidPath(path)) return undefined;
  let current: unknown = source;
  for (const segment of path.split(/\.|\[|\]/).filter((part) => part !== "")) {
    if (current === null || typeof current !== "object") return undefined;
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(segment)) return undefined;
      current = current[Number(segment)];
    } else {
      if (!Object.hasOwn(current, segment)) return undefined;
      current = (current as Record<string, unknown>)[segment];
    }
  }
  return current;
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
