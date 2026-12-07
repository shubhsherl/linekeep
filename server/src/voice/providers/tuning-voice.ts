import { finishResult } from "../result";
import { readPath } from "../text";
import type { DispatchItem, DispatchOptions, DispatchRequest, GuideBlock, ProviderAgent, ProviderSetupContext, VoiceDirection, VoiceProvider } from "../types";

/**
 * Tuning Voice (https://voice.tuningresearch.com). Linekeep posts leads to a flow's Webhook intake URL (the token in the
 * URL is the only credential); the flow's HTTP API step posts the result back to Linekeep with a bearer token.
 */

/** The extraction fields of the production Tuning flow; a new agent starts with them and the result body is built from them. */
export const DEFAULT_EXTRACT_FIELDS = "lead_name, business_name, deals_in_medicines, interested, district, state, business_type, callback_requested, preferred_callback_time, preferred_language, do_not_call, review_notes";
/** Names of the AI-extraction fields the flow defines; each becomes `{{extract.<name>}}` in the result body. */
function extractNames(config: Record<string, string>): string[] {
  return (config.extractFields ?? DEFAULT_EXTRACT_FIELDS).split(",").map((name) => name.trim()).filter(Boolean).slice(0, 20);
}

const WEBHOOK_BATCH = 25;

function leadFor(item: DispatchItem, options: DispatchOptions): Record<string, unknown> {
  return {
    linekeep_request_id: item.requestId,
    phone: item.customer.phone,
    name: item.customer.name,
    ...(item.note ? { note: item.note } : {}),
    // Tuning reads the language by its English name; the key is left out when no language was chosen.
    ...(item.language ? { language: item.language.name } : {}),
    source: "linekeep",
    ...(options.test ? { linekeep_test: true } : {}),
  };
}

const sampleLead = (): DispatchItem => ({
  requestId: "vrq_00000000-0000-4000-8000-000000000000",
  customer: { id: "cus_example", name: "Asha Example", phone: "+919000000000" },
  handler: null,
  note: "Optional note typed by the admin",
  language: { code: "hi", name: "Hindi" },
});

function resultBody(config: Record<string, string>): string {
  const extracted = extractNames(config);
  const body: Record<string, unknown> = {
    call_id: "{{call.id}}",
    call_type: "{{call.type}}",
    status: "{{call.status}}",
    phone: "{{call.phone}}",
    name: "{{call.name}}",
    started_at: "{{call.at}}",
    duration_seconds: "{{call.durationSec}}",
    recording_url: "{{call.recordingUrl}}",
    transcript: "{{call.transcript}}",
    summary: "{{summary.overview}}",
    disposition: "{{summary.disposition}}",
    sentiment: "{{summary.sentiment}}",
    qa_score: "{{qa.score}}",
    linekeep_request_id: "{{row.linekeep_request_id}}",
    extracted: Object.fromEntries(extracted.map((name) => [name, `{{extract.${name}}}`])),
  };
  return JSON.stringify(body, null, 2);
}

export const tuningVoice: VoiceProvider = {
  id: "tuning_voice",
  label: "Tuning Voice",
  description: "AI phone agents from voice.tuningresearch.com. Linekeep sends a lead to a flow; the flow calls the customer and posts the outcome back.",
  supportsTest: true,
  // Tuning's recording links work without signing in for 7 days.
  recordingLinkDays: 7,
  fields: [
    {
      key: "webhookUrl", label: "Webhook intake URL", kind: "text", secret: true, required: true, format: "url", maxLength: 500,
      placeholder: "https://voice.tuningresearch.com/…",
      help: "Copy it from the flow's Webhook intake tile. The token inside the address is the secret, so it is stored encrypted and never shown again. If you get a new URL on the tile, paste it here.",
    },
    {
      key: "extractFields", label: "Extracted field names", kind: "text", format: "names", maxLength: 400, default: DEFAULT_EXTRACT_FIELDS,
      placeholder: DEFAULT_EXTRACT_FIELDS,
      help: "The field names your flow's AI extraction step defines, separated by commas. It starts with the production flow's list; change it if your flow differs. The names go into the result body below so the answers show up under each call, and 'When someone is interested' reads the one named interested.",
    },
  ],
  setupSteps: [
    "In Tuning Voice, open Flows and create a flow. Add a Webhook intake tile, paste the lead sample shown below, and map Phone to phone and Name to name.",
    "Add an AI agent call step after it, with Number to call set to {{contact.phone}}. On that step set Language to From a variable: {{row.language}} (a call with no language chosen uses the script's default). Optionally add AI extraction, Summary & disposition and QA steps.",
    "After the last step add an HTTP API step: Method POST, URL the Result URL below, one header with the Header line below, and the Body (JSON) below.",
    "Copy the tile's Webhook intake URL into the field on this form, save, and switch the flow to Live.",
    "Use Send test call with your own number to check the whole loop before calling customers.",
  ],

  buildDispatch(agent: ProviderAgent, items: DispatchItem[], options: DispatchOptions): DispatchRequest[] {
    const url = agent.secrets.webhookUrl ?? "";
    const requests: DispatchRequest[] = [];
    for (let start = 0; start < items.length; start += WEBHOOK_BATCH) {
      const batch = items.slice(start, start + WEBHOOK_BATCH);
      const leads = batch.map((item) => leadFor(item, options));
      requests.push({
        url,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          // Stable across retries and unique per batch, so a retried request never calls anyone twice.
          "Idempotency-Key": `${options.batchKey}${start > 0 ? `-${start / WEBHOOK_BATCH}` : ""}`.slice(0, 100),
        },
        body: JSON.stringify(leads.length === 1 ? leads[0] : leads),
        requestIds: batch.map((item) => item.requestId),
      });
    }
    return requests;
  },

  parseResult(_agent: ProviderAgent, body: unknown) {
    const read = (path: string) => readPath(body, path);
    const type = typeof read("call_type") === "string" ? String(read("call_type")).toLowerCase() : "";
    const requestId = read("linekeep_request_id");
    const direction: VoiceDirection = type === "inbound" || type === "web" ? "received" : type === "outbound" ? "placed" : requestId ? "placed" : "received";
    return finishResult({
      status: read("status"),
      direction,
      phone: read("phone"),
      name: read("name"),
      externalCallId: read("call_id"),
      requestId,
      durationSeconds: read("duration_seconds"),
      startedAt: read("started_at"),
      summary: read("summary"),
      outcome: read("disposition"),
      extracted: read("extracted"),
      qaScore: read("qa_score"),
      transcript: read("transcript"),
      recordingUrl: read("recording_url"),
      language: read("language"),
      sentiment: read("sentiment"),
    });
  },

  setupGuide(agent: ProviderAgent, context: ProviderSetupContext): GuideBlock[] {
    return [
      { id: "lead", label: "Lead JSON Linekeep sends (paste as the sample on the Webhook intake tile)", multiline: true,
        value: JSON.stringify(leadFor(sampleLead(), { test: false, batchKey: "" }), null, 2),
        help: "Map Phone to phone and Name to name. Everything else is available as {{row.<field>}}, for example {{row.note}}. language is optional: it is only sent when a language is chosen for the call and may be left out per call; the key must be in this sample so the tile reads it as {{row.language}}. When several customers are called at once the same objects are sent as one array." },
      { id: "resultUrl", label: "Result URL (HTTP API step, URL)", value: context.resultUrl },
      { id: "header", label: "Header line (HTTP API step, Headers)", value: context.headerLine,
        help: "Linekeep also accepts the token in an X-Linekeep-Token header. The token is shown once, when the agent is created or its token is regenerated." },
      { id: "body", label: "Body (JSON) for the HTTP API step", multiline: true, value: resultBody(agent.config),
        help: "A value that is exactly one variable keeps its type; a missing value becomes null. Linekeep ignores fields it does not know, so you can delete lines you do not need." },
    ];
  },
};
