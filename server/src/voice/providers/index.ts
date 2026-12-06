import type { VoiceProvider } from "../types";
import { genericWebhook } from "./generic-webhook";
import { tuningVoice } from "./tuning-voice";

/**
 * Every voice vendor Linekeep knows. To add one: write `voice/providers/<id>.ts` exporting a `VoiceProvider` and list it here.
 * The dashboard, the API validation and the result endpoint read this list; nothing else changes.
 */
const providers: VoiceProvider[] = [tuningVoice, genericWebhook];

const byId = new Map(providers.map((provider) => [provider.id, provider]));

export function listProviders(): VoiceProvider[] {
  return providers;
}

export function getProvider(id: string): VoiceProvider | undefined {
  return byId.get(id);
}
