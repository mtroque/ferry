/**
 * Authentication for a public endpoint.
 *
 * The VPS version compared a presented bearer token against a list in a config file.
 * That was adequate behind a private network and is not adequate on the open internet, so:
 *
 *   * **one credential per device.** The agent, the phone and the tablet each have
 *     their own, so any one can be revoked without touching the others.
 *   * **only hashes are stored.** A token is `<deviceId>.<secret>`; the database holds
 *     `sha256(secret)` and nothing else. A dump of the devices table does not let anyone
 *     authenticate.
 *   * **constant-time comparison.** The device id half is an indexed lookup, so exactly
 *     one hash comparison happens per request and it runs in constant time.
 *   * **nothing secret is ever logged.** Only the device id, which is not a secret.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  ENROLL_CODE_ALPHABET,
  ENROLL_CODE_LENGTH,
  parseToken,
  type DeviceRole,
} from "./shared.js";
import type { DeviceRecord, FerryStore } from "./storage/store.js";

export function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

/** 32 bytes of CSPRNG, base64url: 256 bits of entropy in 43 characters. */
export function generateSecret(): string {
  return randomBytes(32).toString("base64url");
}

export function generateEnrollCode(): string {
  // Rejection-free because 32 divides 256 exactly, so each byte maps to one symbol
  // with no modulo bias.
  const bytes = randomBytes(ENROLL_CODE_LENGTH);
  let out = "";
  for (const byte of bytes) out += ENROLL_CODE_ALPHABET[byte % ENROLL_CODE_ALPHABET.length];
  return out;
}

/**
 * Compare two hex digests without leaking where they diverge.
 *
 * Both are fixed-length hex, so there is no length to hide; the guard is only there
 * because `timingSafeEqual` throws on a length mismatch.
 */
export function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

export type AuthFailure =
  | "missing_token"
  | "malformed_token"
  | "unknown_device"
  | "revoked"
  | "bad_secret";

export type AuthResult =
  | { ok: true; device: DeviceRecord }
  | { ok: false; reason: AuthFailure };

/**
 * Verify a presented bearer token.
 *
 * Every failure path returns the same 401 to the caller; the distinct reasons exist
 * only for the server's own log line, which records the device id and the reason and
 * never the token.
 */
export async function authenticate(store: FerryStore, header: string | undefined): Promise<AuthResult> {
  const presented = extractBearer(header);
  if (presented === null) return { ok: false, reason: "missing_token" };

  const parsed = parseToken(presented);
  if (parsed === null) return { ok: false, reason: "malformed_token" };

  // Compute the hash before branching on device existence/revocation so an unknown or
  // revoked device takes the same hashing work as a wrong secret.
  const presentedHash = sha256Hex(parsed.secret);
  const device = await store.findDevice(parsed.deviceId);
  if (!device) return { ok: false, reason: "unknown_device" };
  if (device.revokedAt !== null) return { ok: false, reason: "revoked" };

  if (!constantTimeEqualHex(presentedHash, device.tokenHash)) {
    return { ok: false, reason: "bad_secret" };
  }
  return { ok: true, device };
}

export function extractBearer(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return null;
  const token = match[1]!.trim();
  return token.length > 0 ? token : null;
}

/** `agent` may do everything a `device` may, plus write the catalog. */
export function roleAllows(role: DeviceRole, required: DeviceRole | "any"): boolean {
  if (required === "any") return true;
  if (required === "device") return role === "device" || role === "agent";
  return role === "agent";
}

export interface NewCredential {
  token: string;
  tokenHash: string;
}

export function mintCredential(deviceId: string): NewCredential {
  const secret = generateSecret();
  return { token: `${deviceId}.${secret}`, tokenHash: sha256Hex(secret) };
}
