/**
 * The languages an AI call can start in. Tuning Voice's "From a variable" language field accepts these seven by name or short
 * code and falls back to the script's default for anything else, so Linekeep stores the short code and sends the English name.
 * One list serves the API validation and the dashboard (it is sent with `GET /v1/admin/voice/providers`).
 */
export const VOICE_LANGUAGES = [
  { code: "en", name: "English" },
  { code: "hi", name: "Hindi" },
  { code: "mr", name: "Marathi" },
  { code: "ta", name: "Tamil" },
  { code: "te", name: "Telugu" },
  { code: "kn", name: "Kannada" },
  { code: "bn", name: "Bengali" },
] as const;

export type VoiceLanguage = (typeof VOICE_LANGUAGES)[number];

/** The language for a code or an English name, in any case; undefined for anything else. */
export function findVoiceLanguage(value: string): VoiceLanguage | undefined {
  const wanted = value.trim().toLowerCase();
  return VOICE_LANGUAGES.find((language) => language.code === wanted || language.name.toLowerCase() === wanted);
}
