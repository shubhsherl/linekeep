import { normalizePhone } from "../data/customers";
import { cleanText } from "./text";
import type { NormalizedVoiceResult, ParseOutcome, ReportedStatus, VoiceDirection } from "./types";

/** What a provider could read from the vendor's JSON before it is checked: every value is untrusted. */
export interface RawVoiceResult {
  status: unknown;
  direction: VoiceDirection;
  phone?: unknown;
  name?: unknown;
  externalCallId?: unknown;
  requestId?: unknown;
  durationSeconds?: unknown;
  startedAt?: unknown;
  summary?: unknown;
  outcome?: unknown;
  extracted?: unknown;
  qaScore?: unknown;
  transcript?: unknown;
  recordingUrl?: unknown;
  language?: unknown;
  sentiment?: unknown;
}

export const MAX_EXTRACTED_KEYS = 30;
const MAX_EXTRACTED_TEXT = 500;
const requestIdPattern = /^vrq_[0-9a-f-]{36}$/;

const statusWords: Record<string, ReportedStatus> = {
  completed: "completed", complete: "completed", answered: "completed", success: "completed", successful: "completed", done: "completed", connected: "completed", ended: "completed",
  failed: "failed", failure: "failed", error: "failed", canceled: "failed", cancelled: "failed", timeout: "failed", not_dialled: "failed", not_dialed: "failed", rejected: "failed",
  no_answer: "no_answer", noanswer: "no_answer", unanswered: "no_answer", missed: "no_answer", not_answered: "no_answer",
  busy: "busy",
  in_progress: "in_progress", inprogress: "in_progress", ringing: "in_progress", dialling: "in_progress", dialing: "in_progress", on_call: "in_progress", active: "in_progress", ongoing: "in_progress", started: "in_progress", running: "in_progress",
};

/** A vendor's status word as one of ours; unknown words are `other`. */
export function mapStatus(value: unknown): ReportedStatus {
  if (typeof value !== "string") return "other";
  const word = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return Object.hasOwn(statusWords, word) ? statusWords[word] : "other";
}

function wholeNumber(value: unknown, min: number, max: number): number | null {
  const number = typeof value === "number" ? value : typeof value === "string" && /^\s*-?\d+(\.\d+)?\s*$/.test(value) ? Number(value) : NaN;
  return Number.isFinite(number) && number >= min && number <= max ? number : null;
}

function isoTime(value: unknown): string | null {
  let date: Date | null = null;
  if (typeof value === "number" && Number.isFinite(value)) date = new Date(value < 1e11 ? value * 1000 : value);
  else if (typeof value === "string" && value.trim() !== "") {
    const text = value.trim();
    date = new Date(/^\d{9,13}$/.test(text) ? (Number(text) < 1e11 ? Number(text) * 1000 : Number(text)) : text);
  }
  if (!date || Number.isNaN(date.getTime())) return null;
  const year = date.getUTCFullYear();
  return year >= 2000 && year <= 2100 ? date.toISOString() : null;
}

/** https only, no credentials, no control characters; anything else is dropped rather than stored. */
export function cleanRecordingUrl(value: unknown): string | null {
  const text = cleanText(value, 2000);
  if (!text) return null;
  try {
    const url = new URL(text);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/** Primitive values only, at most 30 keys, text cut to 500 characters. */
export function cleanExtracted(value: unknown): Record<string, string | number | boolean | null> {
  const clean: Record<string, string | number | boolean | null> = {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) return clean;
  for (const [rawKey, entry] of Object.entries(value)) {
    if (Object.keys(clean).length >= MAX_EXTRACTED_KEYS) break;
    const key = cleanText(rawKey, 60);
    if (!key || key === "__proto__" || key === "constructor" || key === "prototype") continue;
    if (typeof entry === "string") clean[key] = cleanText(entry, MAX_EXTRACTED_TEXT);
    else if (typeof entry === "number") { if (Number.isFinite(entry)) clean[key] = entry; }
    else if (typeof entry === "boolean" || entry === null) clean[key] = entry;
    else if (Array.isArray(entry)) {
      const parts = entry.filter((part) => ["string", "number", "boolean"].includes(typeof part)).map(String);
      clean[key] = cleanText(parts.join(", "), MAX_EXTRACTED_TEXT);
    }
  }
  return clean;
}

/**
 * The checks every provider shares: a provider reads the vendor's JSON into `RawVoiceResult`, this turns it into a
 * bounded `NormalizedVoiceResult` or a fixed field-level reason (never the submitted value).
 */
export function finishResult(raw: RawVoiceResult): ParseOutcome {
  const rawId = typeof raw.externalCallId === "number" ? String(raw.externalCallId) : raw.externalCallId;
  if (rawId !== undefined && rawId !== null && rawId !== "") {
    if (typeof rawId !== "string") return { ok: false, field: "externalCallId", reason: "must be text or a number" };
    if (rawId.length > 200) return { ok: false, field: "externalCallId", reason: "is longer than 200 characters" };
  }
  const externalCallId = cleanText(rawId, 200);
  const requestId = typeof raw.requestId === "string" && requestIdPattern.test(raw.requestId.trim()) ? raw.requestId.trim() : null;
  const phoneText = typeof raw.phone === "number" ? String(raw.phone) : raw.phone;
  const phone = typeof phoneText === "string" && phoneText.length <= 64 ? (normalizePhone(phoneText)?.phone ?? null) : null;
  if (!externalCallId && !requestId && !phone) {
    return { ok: false, field: "externalCallId", reason: "is missing; send a call id, a Linekeep request id or a valid phone number" };
  }
  const result: NormalizedVoiceResult = {
    status: mapStatus(raw.status),
    direction: raw.direction,
    phone,
    name: cleanText(raw.name, 200),
    externalCallId,
    requestId,
    durationSeconds: (() => { const seconds = wholeNumber(raw.durationSeconds, 0, 86400); return seconds === null ? null : Math.round(seconds); })(),
    startedAt: isoTime(raw.startedAt),
    summary: cleanText(raw.summary, 4000, true),
    outcome: cleanText(raw.outcome, 200),
    extracted: cleanExtracted(raw.extracted),
    qaScore: wholeNumber(raw.qaScore, 0, 100),
    transcript: cleanText(raw.transcript, 40000, true),
    recordingUrl: cleanRecordingUrl(raw.recordingUrl),
    language: cleanText(raw.language, 40),
    sentiment: (() => { const word = cleanText(raw.sentiment, 20)?.toLowerCase(); return word && /^[a-z][a-z ]{0,19}$/.test(word) ? word : null; })(),
  };
  return { ok: true, result };
}
