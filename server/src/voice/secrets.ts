import type { Env } from "../env";
import { canEncrypt } from "../settings/crypto";
import { SettingsEncryptionUnavailableError, cipherFor } from "../settings/store";
import { sha256Hex } from "./text";

// Bound into every sealed blob, so a blob copied to another agent (or into app_settings) does not open.
const aad = (agentId: string) => `voice.agent:${agentId}`;

export function encryptionReady(env: Pick<Env, "TOKEN_HASH_SECRET">): boolean {
  return canEncrypt(env.TOKEN_HASH_SECRET);
}

/** One AES-GCM sealed JSON object with the settings cipher; null when there is nothing to keep. */
export async function sealSecrets(env: Pick<Env, "TOKEN_HASH_SECRET">, agentId: string, secrets: Record<string, string>): Promise<string | null> {
  if (Object.keys(secrets).length === 0) return null;
  if (!canEncrypt(env.TOKEN_HASH_SECRET)) throw new SettingsEncryptionUnavailableError();
  return (await cipherFor(env.TOKEN_HASH_SECRET)).encrypt(aad(agentId), JSON.stringify(secrets));
}

/** The secrets of an agent, or null when they cannot be read (key changed, tampering, no key). */
export async function openSecrets(env: Pick<Env, "TOKEN_HASH_SECRET">, agentId: string, stored: string | null): Promise<Record<string, string> | null> {
  if (stored === null) return {};
  if (!canEncrypt(env.TOKEN_HASH_SECRET)) return null;
  try {
    const parsed: unknown = JSON.parse(await (await cipherFor(env.TOKEN_HASH_SECRET)).decrypt(aad(agentId), stored));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch {
    return null;
  }
}

/** The bearer token a vendor presents with its results. 256 random bits; only its hash is stored. */
export function generateToken(): string {
  return `lkv_${Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export const hashToken = sha256Hex;
