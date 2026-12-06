import type { Env } from "../env";
import { createVoiceRepository } from "./repository";
import { allowLocalVendor, checkVendorUrl } from "./url-guard";

export const MAX_RECORDING_BYTES = 25 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const FETCH_TIMEOUT_MS = 30_000;

const extensions: Record<string, string> = {
  "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/wav": "wav", "audio/x-wav": "wav", "audio/wave": "wav",
  "audio/ogg": "ogg", "audio/mp4": "m4a", "audio/aac": "aac", "audio/webm": "webm",
};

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

/**
 * Copies a call's recording from the vendor's link into the private bucket. https only, every redirect checked again, 25 MB at
 * most, audio only. Never throws: a failed copy leaves the link in place and the call untouched. Returns whether it is stored.
 */
export async function storeRecording(env: Env, callId: string, link: string): Promise<boolean> {
  try {
    const repository = createVoiceRepository(env.DB);
    const call = await repository.getCall(callId);
    if (!call || call.recording_key) return Boolean(call?.recording_key);
    let target = link;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const checked = checkVendorUrl(target, allowLocalVendor(env));
      if (!checked.ok) return false;
      const response = await fetch(checked.url.toString(), { redirect: "manual", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (response.status >= 300 && response.status < 400) {
        const next = response.headers.get("Location");
        await response.body?.cancel().catch(() => undefined);
        if (!next) return false;
        target = new URL(next, checked.url).toString();
        continue;
      }
      if (!response.ok) { await response.body?.cancel().catch(() => undefined); return false; }
      const type = (response.headers.get("Content-Type") ?? "").split(";")[0].trim().toLowerCase();
      if (!type.startsWith("audio/") && type !== "application/octet-stream") { await response.body?.cancel().catch(() => undefined); return false; }
      const bytes = await readLimited(response, MAX_RECORDING_BYTES);
      if (!bytes || bytes.byteLength === 0) return false;
      const key = `voice-recordings/${callId}.${extensions[type] ?? "bin"}`;
      await env.RECORDINGS.put(key, bytes, { httpMetadata: { contentType: type === "application/octet-stream" ? "audio/mpeg" : type } });
      await repository.setRecordingKey(callId, key);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}
