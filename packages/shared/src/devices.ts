/**
 * Device credentials and enrollment.
 *
 * The server is on the public internet now, so "one bearer token in a config file" is
 * no longer enough: each device — the agent, the phone, the tablet — gets its own
 * credential with its own role, and revoking one leaves the others working.
 *
 * A token is `<deviceId>.<secret>`:
 *
 *   * the id half is a lookup key, so verification is one indexed row read rather than
 *     a scan over every credential, and the id can be logged;
 *   * the secret half is 32 random bytes, base64url. Only `sha256(secret)` is ever
 *     stored, and the comparison is constant-time.
 *
 * sha256 rather than bcrypt/argon2 on purpose: the secret is 256 bits of CSPRNG output,
 * not a password, so there is no dictionary to slow an attacker down with — and a
 * deliberately slow hash on a per-request auth check in a serverless function is a
 * latency cost with nothing bought for it.
 */

export type DeviceRole = "device" | "agent";

export const DEVICE_ROLES: readonly DeviceRole[] = ["device", "agent"];

export function isDeviceRole(value: unknown): value is DeviceRole {
  return value === "device" || value === "agent";
}

export interface Device {
  id: string;
  /** Human label, shown in `ferry-agent devices`. Never used for auth. */
  name: string;
  role: DeviceRole;
  createdAt: number;
  lastSeenAt: number | null;
  /** Non-null once revoked. The row is kept so the id can never be reused. */
  revokedAt: number | null;
}

/** Device ids are the lookup half of a token, so they have to be URL- and log-safe. */
export const DEVICE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;

export function isDeviceId(value: unknown): value is string {
  return typeof value === "string" && DEVICE_ID_PATTERN.test(value);
}

export interface ParsedToken {
  deviceId: string;
  secret: string;
}

/**
 * Split a presented token. Returns null for anything malformed, so the caller can
 * answer 401 without a row read.
 */
export function parseToken(presented: string): ParsedToken | null {
  const dot = presented.indexOf(".");
  if (dot <= 0 || dot === presented.length - 1) return null;
  const deviceId = presented.slice(0, dot);
  const secret = presented.slice(dot + 1);
  if (!isDeviceId(deviceId)) return null;
  // 32 bytes base64url is 43 characters. Reject both shorter and absurdly long secrets.
  if (secret.length < 43 || secret.length > 128 || !/^[A-Za-z0-9_-]+$/.test(secret)) return null;
  return { deviceId, secret };
}

export function formatToken(deviceId: string, secret: string): string {
  return `${deviceId}.${secret}`;
}

// ---------------------------------------------------------------------------
// Enrollment
// ---------------------------------------------------------------------------

/**
 * One-time enrollment codes.
 *
 * The agent mints a code and prints it; the Android device redeems it for its own
 * long-lived credential. A plaintext device token therefore never has to be typed into
 * a phone, copied through a clipboard, or stored anywhere but the device that owns it.
 *
 * Codes are short because they are typed by hand, and that is affordable only because
 * they are single-use, expire in 15 minutes, and are rate limited like everything else.
 */
export const ENROLL_CODE_TTL_MS = 15 * 60 * 1000;

/** Crockford-style alphabet: no I, L, O, U, so nothing is ambiguous on a phone screen. */
export const ENROLL_CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const ENROLL_CODE_LENGTH = 10;
export const ENROLL_CODE_PATTERN = /^[0-9A-HJKMNP-TV-Z]{10}$/;

/** Accepts the forms a human actually types: lower case, spaces, dashes. */
export function normalizeEnrollCode(raw: string): string | null {
  const cleaned = raw.toUpperCase().replace(/[\s-]/g, "");
  return ENROLL_CODE_PATTERN.test(cleaned) ? cleaned : null;
}

export function formatEnrollCode(code: string): string {
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

export interface EnrollMintRequest {
  /** The role the redeeming device will get. Only ever "device" in practice. */
  role?: DeviceRole;
  /** Label for the credential the code creates. */
  name?: string;
}

export interface EnrollMintResponse {
  code: string;
  expiresAt: number;
  role: DeviceRole;
}

export interface EnrollRedeemRequest {
  code: string;
  /** The id the device wants. Must be free, and becomes the token's lookup half. */
  deviceId: string;
  name?: string;
}

export interface EnrollRedeemResponse {
  /** Returned exactly once. The server keeps only its hash. */
  token: string;
  device: Device;
}

export interface DevicesResponse {
  devices: Device[];
}
