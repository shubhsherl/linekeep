import { checkVendorUrl } from "./url-guard";
import { parseBodyTemplate } from "./template";
import { isValidPath } from "./text";
import type { ProviderField, VoiceProvider } from "./types";

// Headers the platform or Linekeep sets itself; an administrator cannot override them.
const reservedHeaders = new Set([
  "host", "content-length", "connection", "transfer-encoding", "upgrade", "te", "trailer", "expect", "idempotency-key",
  "content-type", "cookie", "proxy-authorization", "cf-connecting-ip", "x-forwarded-for",
]);
const MAX_HEADERS = 10;

/** A reason the value is unusable, or null. Reasons never contain the value. */
export function checkFieldValue(field: ProviderField, value: string, allowLocal: boolean): string | null {
  if (value.length > field.maxLength) return `is longer than ${field.maxLength} characters`;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) return "contains control characters";
  switch (field.format) {
    case "url": {
      const checked = checkVendorUrl(value, allowLocal);
      return checked.ok ? null : checked.reason;
    }
    case "json_template": {
      const checked = parseBodyTemplate(value);
      return checked.ok ? null : checked.reason;
    }
    case "header_lines": {
      const lines = value.split("\n").map((line) => line.trim()).filter(Boolean);
      if (lines.length > MAX_HEADERS) return `has more than ${MAX_HEADERS} headers`;
      for (const line of lines) {
        const colon = line.indexOf(":");
        const name = colon > 0 ? line.slice(0, colon).trim() : "";
        if (!/^[A-Za-z0-9-]{1,60}$/.test(name) || line.slice(colon + 1).trim() === "") return "needs each line written as Name: value";
        if (reservedHeaders.has(name.toLowerCase())) return "cannot set that header (Linekeep sets it itself)";
        if (line.length > 600) return "has a header line that is too long";
      }
      return null;
    }
    case "path":
      return isValidPath(value) ? null : "must be a path such as call.status or items[0].id";
    case "names": {
      const names = value.split(",").map((name) => name.trim()).filter(Boolean);
      if (names.length > 20) return "lists more than 20 names";
      return names.every((name) => /^[A-Za-z_][A-Za-z0-9_]{0,40}$/.test(name)) ? null : "must be names made of letters, digits and underscores, separated by commas";
    }
    default:
      return null;
  }
}

/** Trims a submitted value; multi-line text keeps its lines. */
export function tidyValue(field: ProviderField, value: string): string {
  return field.kind === "textarea" ? value.replace(/\r\n?/g, "\n").trim() : value.replace(/[\r\n\t]+/g, " ").trim();
}

export function fieldsByKey(provider: VoiceProvider): Map<string, ProviderField> {
  return new Map(provider.fields.map((field) => [field.key, field]));
}
