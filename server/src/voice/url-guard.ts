import type { Env } from "../env";

export const MAX_VENDOR_URL_LENGTH = 500;
export const VENDOR_TIMEOUT_MS = 15_000;

export type UrlCheck = { ok: true; url: URL } | { ok: false; reason: string };

const blockedSuffixes = [".localhost", ".internal", ".local", ".localdomain", ".lan", ".home.arpa", ".corp", ".intranet", ".private"];

/**
 * Only public https addresses an administrator typed: no credentials in the URL, no IP literals (any notation), no
 * single-label or local-looking hosts. The Worker cannot resolve names itself, so this is the part of the guard that can
 * run here; Cloudflare's network refuses private ranges on its own. `allowLocal` (development only) lets a local stub through.
 */
export function checkVendorUrl(raw: string, allowLocal = false): UrlCheck {
  if (raw.length > MAX_VENDOR_URL_LENGTH) return { ok: false, reason: `is longer than ${MAX_VENDOR_URL_LENGTH} characters` };
  if (/[\u0000-\u0020\u007f]/.test(raw)) return { ok: false, reason: "contains spaces or control characters" };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "is not a valid web address" };
  }
  if (url.username || url.password) return { ok: false, reason: "must not contain a user name or password" };
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (allowLocal && (url.protocol === "http:" || url.protocol === "https:") && ["localhost", "127.0.0.1"].includes(host)) return { ok: true, url };
  if (url.protocol !== "https:") return { ok: false, reason: "must start with https://" };
  // The URL parser has already turned every IPv4 notation (0x7f.1, 2130706433) into dotted decimal and wrapped IPv6 in brackets.
  if (host.startsWith("[") || host.includes(":") || /^[0-9.]+$/.test(host)) return { ok: false, reason: "must use a host name, not an IP address" };
  if (host === "localhost" || !host.includes(".") || blockedSuffixes.some((suffix) => host.endsWith(suffix))) {
    return { ok: false, reason: "must be a public host name" };
  }
  // A real top-level domain has a letter in it ("com", "xn--p1ai"); this also refuses odd all-numeric or hex endings.
  if (!/^[a-z0-9-]*[a-z][a-z0-9-]*$/.test(host.split(".").at(-1) ?? "")) return { ok: false, reason: "must use a public host name" };
  return { ok: true, url };
}

/** Local stubs are allowed only on a development deployment that asks for it. */
export function allowLocalVendor(env: Pick<Env, "ENVIRONMENT" | "VOICE_ALLOW_LOCAL_VENDOR">): boolean {
  return env.ENVIRONMENT === "development" && env.VOICE_ALLOW_LOCAL_VENDOR === "true";
}

/** Fixed reasons a vendor request can fail; the dashboard words them. Never vendor text, a URL or a token. */
export type VendorFailure =
  | "vendor_url_invalid" | "vendor_forbidden" | "vendor_flow_off" | "vendor_rejected" | "rate_limited"
  | "vendor_unavailable" | "network_error" | "timeout" | "redirect_blocked" | "not_configured";

export type VendorOutcome = { ok: true } | { ok: false; reason: VendorFailure };

function reasonForStatus(status: number): VendorFailure {
  if (status === 401 || status === 403) return "vendor_forbidden";
  if (status === 404 || status === 410) return "vendor_url_invalid";
  if (status === 409) return "vendor_flow_off";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "vendor_unavailable";
  if (status >= 300 && status < 400) return "redirect_blocked";
  return "vendor_rejected";
}

/**
 * One POST to a vendor: redirects are never followed, 15 seconds at most per attempt. A network error, a 429 or a 5xx is
 * tried once more with the same request (the caller's Idempotency-Key makes that safe).
 */
export async function postToVendor(
  env: Pick<Env, "ENVIRONMENT" | "VOICE_ALLOW_LOCAL_VENDOR">,
  request: { url: string; headers: Record<string, string>; body: string },
  attempts = 2,
): Promise<VendorOutcome> {
  const checked = checkVendorUrl(request.url, allowLocalVendor(env));
  if (!checked.ok) return { ok: false, reason: "vendor_url_invalid" };
  let last: VendorFailure = "network_error";
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetch(checked.url.toString(), {
        method: "POST",
        headers: request.headers,
        body: request.body,
        redirect: "manual",
        signal: AbortSignal.timeout(VENDOR_TIMEOUT_MS),
      });
      await response.body?.cancel().catch(() => undefined);
      if (response.status >= 200 && response.status < 300) return { ok: true };
      last = reasonForStatus(response.status);
      if (last !== "vendor_unavailable" && last !== "rate_limited") return { ok: false, reason: last };
      const wait = Number(response.headers.get("Retry-After"));
      if (last === "rate_limited" && !(Number.isFinite(wait) && wait <= 2)) return { ok: false, reason: last };
      if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, Math.min(Math.max(wait || 0, 0.25), 2) * 1000));
    } catch (error) {
      last = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError") ? "timeout" : "network_error";
      if (last === "timeout") return { ok: false, reason: last };
    }
  }
  return { ok: false, reason: last };
}
