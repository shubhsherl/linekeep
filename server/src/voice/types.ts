/**
 * The contract between Linekeep and one kind of voice vendor. A provider is a plain object in
 * `voice/providers/<id>.ts`, registered in `voice/providers/index.ts`; nothing else in the code base names a vendor.
 */
import type { VoiceLanguage } from "./languages";


export const callStatuses = ["queued", "in_progress", "completed", "failed", "no_answer", "busy", "other"] as const;
export type VoiceCallStatus = (typeof callStatuses)[number];
/** What a vendor can report: everything except our own `queued`. */
export type ReportedStatus = Exclude<VoiceCallStatus, "queued">;
export type VoiceDirection = "placed" | "received";

/** How the dashboard draws and validates a configuration field. */
export type FieldFormat = "plain" | "url" | "json_template" | "header_lines" | "path" | "names";

export interface ProviderField {
  key: string;
  label: string;
  help?: string;
  placeholder?: string;
  /** Fields with the same group are shown together under that heading. */
  group?: string;
  kind: "text" | "textarea";
  /** Stored encrypted and never returned: the dashboard only learns whether it is set and a masked hint. */
  secret?: boolean;
  required?: boolean;
  format?: FieldFormat;
  maxLength: number;
  /** Value a new agent starts with. */
  default?: string;
}

/** A value the administrator copies into the vendor's console (result URL, header, body template ...). */
export interface GuideBlock {
  id: string;
  label: string;
  value: string;
  help?: string;
  /** Multi-line JSON or text, shown in a code box. */
  multiline?: boolean;
}

/** An agent as a provider sees it: plain config plus the decrypted secrets. Never serialised to a client. */
export interface ProviderAgent {
  id: string;
  name: string;
  config: Record<string, string>;
  secrets: Record<string, string>;
}

export interface DispatchItem {
  /** Our correlation id (`vrq_...`), echoed back by the vendor in the result. */
  requestId: string;
  customer: { id: string; name: string; phone: string };
  handler: { name: string; phone: string } | null;
  note: string | null;
  /** The language the call should start in; null leaves the vendor's default. */
  language: VoiceLanguage | null;
}

export interface DispatchOptions {
  /** A marked test call, never a real customer. */
  test: boolean;
  /** Unique per dispatch and stable across retries; a vendor that supports idempotency keys receives it. */
  batchKey: string;
}

/** One HTTP request to the vendor, and the calls it carries. */
export interface DispatchRequest {
  url: string;
  method: "POST";
  headers: Record<string, string>;
  body: string;
  requestIds: string[];
}

export interface NormalizedVoiceResult {
  status: ReportedStatus;
  direction: VoiceDirection;
  /** As the vendor wrote it; normalized when the call is stored. */
  phone: string | null;
  name: string | null;
  externalCallId: string | null;
  requestId: string | null;
  durationSeconds: number | null;
  startedAt: string | null;
  summary: string | null;
  outcome: string | null;
  extracted: Record<string, string | number | boolean | null>;
  qaScore: number | null;
  transcript: string | null;
  recordingUrl: string | null;
  language: string | null;
  sentiment: string | null;
}

export type ParseOutcome =
  | { ok: true; result: NormalizedVoiceResult }
  | { ok: false; field: string; reason: string };

export interface ProviderSetupContext {
  /** `https://host/v1/webhooks/voice/<agent id>`. */
  resultUrl: string;
  /** The header Linekeep expects, with the real token only right after it was generated. */
  headerLine: string;
}

export interface VoiceProvider {
  id: string;
  label: string;
  description: string;
  fields: ProviderField[];
  /** Numbered instructions for the administrator, shown next to the form. */
  setupSteps: string[];
  supportsTest: boolean;
  /** How many days the vendor keeps a recording link usable; absent when unknown. */
  recordingLinkDays?: number;
  /** Cross-field checks after every field passed its own; returns [field key, reason] or null. */
  validate?(values: Record<string, string>): [string, string] | null;
  /** True when the dispatch uses the handler's name or number, so the server looks it up. */
  usesHandlers?(agent: ProviderAgent): boolean;
  buildDispatch(agent: ProviderAgent, items: DispatchItem[], options: DispatchOptions): DispatchRequest[];
  parseResult(agent: ProviderAgent, body: unknown): ParseOutcome;
  /** Copy-and-paste blocks for the vendor's console. */
  setupGuide(agent: ProviderAgent, context: ProviderSetupContext): GuideBlock[];
}
