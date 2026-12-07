import type { Env } from "../env";
import { createVoiceRepository } from "./repository";
import { allowLocalVendor, checkVendorUrl } from "./url-guard";

export const MAX_RECORDING_BYTES = 25 * 1024 * 1024;
/** A pending copy is retried by the half-hourly job for this long after the call. */
export const RECORDING_RETRY_DAYS = 7;
/** Copies the half-hourly job attempts per run: each is a few subrequests, and the platform caps them per invocation. */
const RETRIES_PER_RUN = 8;
const MAX_REDIRECTS = 3;
const FETCH_TIMEOUT_MS = 30_000;

const extensions: Record<string, string> = {
  "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/wav": "wav", "audio/x-wav": "wav", "audio/wave": "wav",
  "audio/ogg": "ogg", "audio/mp4": "m4a", "audio/aac": "aac", "audio/webm": "webm",
};

/** Fixed outcomes of a copy; the dashboard words each of them. Never the vendor's text or address. */
export type CopyOutcome =
  | "stored" | "already_stored" | "no_link" | "not_found" | "not_ready" | "too_large" | "not_audio" | "link_refused" | "failed";

/** Reads at most `limit` bytes; null when the body is larger. */
async function readLimited(response: Response, limit: number): Promise<Uint8Array | null> {
  const declared = Number(response.headers.get("Content-Length"));
  if (Number.isFinite(declared) && declared > limit) return null;
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

async function discard(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

/**
 * Copies a call's recording from the vendor's link into the private bucket. https only, every redirect checked again, 25 MB at
 * most, audio only. Never throws; the outcome says why a copy did not happen. `not_ready` means the vendor answered 404 or 410,
 * which a fresh recording does for about a minute, so trying again later is worth it.
 */
export async function copyRecording(env: Env, callId: string): Promise<CopyOutcome> {
  try {
    const repository = createVoiceRepository(env.DB);
    const call = await repository.getCall(callId);
    if (!call) return "not_found";
    if (call.recording_key) return "already_stored";
    if (!call.recording_url) return "no_link";
    let target = call.recording_url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const checked = checkVendorUrl(target, allowLocalVendor(env));
      if (!checked.ok) return "link_refused";
      const response = await fetch(checked.url.toString(), { redirect: "manual", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (response.status >= 300 && response.status < 400) {
        const next = response.headers.get("Location");
        await discard(response);
        if (!next) return "failed";
        target = new URL(next, checked.url).toString();
        continue;
      }
      if (response.status === 404 || response.status === 410) { await discard(response); return "not_ready"; }
      if (!response.ok) { await discard(response); return "failed"; }
      const type = (response.headers.get("Content-Type") ?? "").split(";")[0].trim().toLowerCase();
      if (!type.startsWith("audio/") && type !== "application/octet-stream") { await discard(response); return "not_audio"; }
      const bytes = await readLimited(response, MAX_RECORDING_BYTES);
      if (!bytes) return "too_large";
      if (bytes.byteLength === 0) return "failed";
      const key = `voice-recordings/${callId}.${extensions[type] ?? "bin"}`;
      await env.RECORDINGS.put(key, bytes, { httpMetadata: { contentType: type === "application/octet-stream" ? "audio/mpeg" : type } });
      await repository.setRecordingKey(callId, key);
      return "stored";
    }
    return "failed";
  } catch {
    return "failed";
  }
}

/** The half-hourly job: tries the copies still pending for agents that keep recordings, for a week after each call. Counts only. */
export async function retryPendingRecordings(env: Env, now: Date = new Date()): Promise<{ tried: number; stored: number }> {
  const since = new Date(now.getTime() - RECORDING_RETRY_DAYS * 86_400_000).toISOString();
  const ids = await createVoiceRepository(env.DB).pendingRecordings(since, RETRIES_PER_RUN);
  let stored = 0;
  for (const id of ids) if ((await copyRecording(env, id)) === "stored") stored++;
  return { tried: ids.length, stored };
}
