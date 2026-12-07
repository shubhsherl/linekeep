import { finishResult } from "../result";
import { bodyPlaceholders, parseBodyTemplate, renderTemplate, type BodyPlaceholder } from "../template";
import { readPath } from "../text";
import type { DispatchItem, DispatchOptions, DispatchRequest, GuideBlock, ProviderAgent, ProviderField, ProviderSetupContext, VoiceDirection, VoiceProvider } from "../types";

/**
 * Any voice agent that accepts a JSON webhook and can POST JSON back: the administrator supplies the request URL, optional
 * headers and a JSON body template with Linekeep placeholders, and names where each result value sits in the JSON it posts back.
 */

const defaultTemplate = `{
  "name": "{{customer.name}}",
  "phone": "{{customer.phone}}",
  "reference": "{{request.id}}",
  "note": "{{note}}"
}`;

/** Result mapping: where in the incoming JSON each value lives (dot paths such as call.status or items[0].id). */
const mapping: { key: string; label: string; help?: string }[] = [
  { key: "mapExternalCallId", label: "Call id", help: "The vendor's unique call id. Makes a repeated delivery update the same call instead of adding one." },
  { key: "mapRequestId", label: "Linekeep request id", help: "Where the vendor echoes back the value sent as {{request.id}}. It ties the result to the customer you called." },
  { key: "mapStatus", label: "Status", help: "Words such as completed, failed, no-answer, busy or in_progress are understood; anything else is shown as Other." },
  { key: "mapPhone", label: "Phone number" },
  { key: "mapName", label: "Contact name (optional)" },
  { key: "mapDirection", label: "Direction (optional)", help: "inbound/received or outbound/placed. Without it, a result that carries a Linekeep request id counts as placed." },
  { key: "mapStartedAt", label: "Started at (optional)" },
  { key: "mapDuration", label: "Duration in seconds (optional)" },
  { key: "mapSummary", label: "Summary (optional)" },
  { key: "mapDisposition", label: "Outcome or disposition (optional)" },
  { key: "mapQaScore", label: "QA score 0-100 (optional)" },
  { key: "mapRecordingUrl", label: "Recording URL (optional)", help: "Only https links are kept." },
  { key: "mapTranscript", label: "Transcript (optional)", help: "Kept only when the agent is set to store transcripts." },
  { key: "mapExtracted", label: "Extracted fields (optional)", help: "A JSON object of answers (at most 30 fields; text is cut to 500 characters)." },
  { key: "mapLanguage", label: "Language (optional)" },
  { key: "mapSentiment", label: "Sentiment (optional)", help: "A word such as positive, neutral or negative." },
];

const mappingFields: ProviderField[] = mapping.map((entry) => ({
  key: entry.key, label: entry.label, help: entry.help, kind: "text", format: "path", maxLength: 120, group: "Result mapping",
  placeholder: "call.status",
}));

function itemValues(item: DispatchItem): Partial<Record<BodyPlaceholder, string>> {
  return {
    "customer.name": item.customer.name,
    "customer.phone": item.customer.phone,
    "customer.id": item.customer.id,
    "request.id": item.requestId,
    "handler.name": item.handler?.name ?? "",
    "handler.phone": item.handler?.phone ?? "",
    note: item.note ?? "",
    language: item.language?.name ?? "",
    "language.code": item.language?.code ?? "",
  };
}

/** `Name: value` lines to a header object; lines that are blank or malformed are skipped (the form refuses them first). */
export function parseHeaderLines(text: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    headers[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
  }
  return headers;
}

export const genericWebhook: VoiceProvider = {
  id: "generic_webhook",
  label: "Generic webhook agent",
  description: "Any voice agent that accepts a JSON webhook and can post the call result back as JSON. You describe both sides here.",
  supportsTest: true,
  fields: [
    {
      key: "url", label: "Request URL", kind: "text", secret: true, required: true, format: "url", maxLength: 500, placeholder: "https://agent.example.com/hooks/…",
      help: "Where Linekeep posts each call request. Stored encrypted because addresses often carry a secret.",
    },
    {
      key: "headers", label: "Headers (optional)", kind: "textarea", secret: true, format: "header_lines", maxLength: 2000,
      placeholder: "Authorization: Bearer …", help: "One per line as Name: value, up to 10. Content-Type: application/json is added for you. Stored encrypted.",
    },
    {
      key: "bodyTemplate", label: "Request body (JSON)", kind: "textarea", required: true, format: "json_template", maxLength: 6000, default: defaultTemplate,
      help: `A JSON object. Use these placeholders inside text values: ${bodyPlaceholders.map((name) => `{{${name}}}`).join(", ")}. Include {{request.id}} so the agent can send it back.`,
    },
    ...mappingFields,
  ],
  setupSteps: [
    "In your voice agent's console, find the webhook or API that starts a call and copy its URL and any authentication header into this form.",
    "Write the JSON body it expects, using the Linekeep placeholders for the customer's name and number and {{request.id}} for the reference.",
    "Configure the agent to POST the call result as JSON to the Result URL below with the Header line below (an Authorization: Bearer header, or X-Linekeep-Token).",
    "Under Result mapping, enter the path of each value in that JSON, for example call.status or data.recording_url. A call id or the request id is required.",
    "Use Send test call with your own number to check the whole loop.",
  ],

  validate(values) {
    if (!values.mapExternalCallId?.trim() && !values.mapRequestId?.trim()) {
      return ["mapExternalCallId", "or Linekeep request id must be set so results can be matched to calls"];
    }
    return null;
  },

  usesHandlers(agent: ProviderAgent): boolean {
    const template = parseBodyTemplate(agent.config.bodyTemplate ?? "");
    return template.ok && [...template.uses].some((name) => name.startsWith("handler."));
  },

  buildDispatch(agent: ProviderAgent, items: DispatchItem[], options: DispatchOptions): DispatchRequest[] {
    const template = parseBodyTemplate(agent.config.bodyTemplate ?? "");
    if (!template.ok) return [];
    const extra = parseHeaderLines(agent.secrets.headers ?? "");
    return items.map((item) => ({
      url: agent.secrets.url ?? "",
      method: "POST" as const,
      headers: {
        ...extra,
        "Content-Type": "application/json",
        // One request per customer, so the key is the call's own id.
        "Idempotency-Key": item.requestId,
      },
      body: JSON.stringify(renderTemplate(template.value, itemValues(item))),
      requestIds: [item.requestId],
    }));
  },

  parseResult(agent: ProviderAgent, body: unknown) {
    const at = (key: string): unknown => {
      const path = agent.config[key]?.trim();
      return path ? readPath(body, path) : undefined;
    };
    const requestId = at("mapRequestId");
    const said = typeof at("mapDirection") === "string" ? String(at("mapDirection")).toLowerCase() : "";
    const direction: VoiceDirection = /^(in|received|incoming)/.test(said) ? "received" : /^(out|placed|outgoing)/.test(said) ? "placed" : requestId ? "placed" : "received";
    return finishResult({
      status: at("mapStatus"),
      direction,
      phone: at("mapPhone"),
      name: at("mapName"),
      externalCallId: at("mapExternalCallId"),
      requestId,
      durationSeconds: at("mapDuration"),
      startedAt: at("mapStartedAt"),
      summary: at("mapSummary"),
      outcome: at("mapDisposition"),
      extracted: at("mapExtracted"),
      qaScore: at("mapQaScore"),
      transcript: at("mapTranscript"),
      recordingUrl: at("mapRecordingUrl"),
      language: at("mapLanguage"),
      sentiment: at("mapSentiment"),
    });
  },

  setupGuide(agent: ProviderAgent, context: ProviderSetupContext): GuideBlock[] {
    const template = parseBodyTemplate(agent.config.bodyTemplate ?? "");
    const preview = template.ok
      ? JSON.stringify(renderTemplate(template.value, itemValues({
        requestId: "vrq_00000000-0000-4000-8000-000000000000",
        customer: { id: "cus_example", name: "Asha Example", phone: "+919000000000" },
        handler: { name: "Ravi Handler", phone: "+919000000001" }, note: "Optional note typed by the admin", language: { code: "hi", name: "Hindi" },
      })), null, 2)
      : "";
    return [
      ...(preview ? [{ id: "preview", label: "Request body Linekeep sends (example values)", multiline: true, value: preview } satisfies GuideBlock] : []),
      { id: "resultUrl", label: "Result URL (where the agent posts the call result)", value: context.resultUrl },
      { id: "header", label: "Header line", value: context.headerLine,
        help: "The token is shown once, when the agent is created or its token is regenerated. X-Linekeep-Token: <token> is accepted as well." },
    ];
  },
};
