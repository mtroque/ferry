/**
 * Server config. One JSON file, no environment-variable sprawl: the bearer tokens
 * live here, and a token in a shell profile is a token in a shell history.
 */
import { readFileSync } from "node:fs";
import type { DeviceRole } from "@ferry/shared";

export interface TokenEntry {
  token: string;
  deviceId: string;
  role: DeviceRole;
}

export interface ServerConfig {
  /** Bind address. Defaults to 127.0.0.1 — the tailnet reaches it via `tailscale serve`. */
  host: string;
  port: number;
  /** Path to the SQLite file. ":memory:" is accepted for tests. */
  database: string;
  tokens: TokenEntry[];
}

export const DEFAULT_CONFIG_PATHS = [
  process.env.FERRY_SERVER_CONFIG,
  "./server.config.json",
  "/etc/ferry/server.json",
].filter((p): p is string => typeof p === "string" && p.length > 0);

export function parseServerConfig(raw: unknown, source: string): ServerConfig {
  if (typeof raw !== "object" || raw === null) throw new Error(`${source}: config must be a JSON object`);
  const o = raw as Record<string, unknown>;

  const database = typeof o.database === "string" && o.database.length > 0 ? o.database : null;
  if (!database) throw new Error(`${source}: "database" must be a non-empty string`);

  if (!Array.isArray(o.tokens) || o.tokens.length === 0) {
    throw new Error(`${source}: "tokens" must be a non-empty array`);
  }
  const tokens: TokenEntry[] = o.tokens.map((entry, i) => {
    if (typeof entry !== "object" || entry === null) throw new Error(`${source}: tokens[${i}] must be an object`);
    const t = entry as Record<string, unknown>;
    if (typeof t.token !== "string" || t.token.length < 16) {
      throw new Error(`${source}: tokens[${i}].token must be a string of at least 16 characters`);
    }
    if (typeof t.deviceId !== "string" || t.deviceId.length === 0) {
      throw new Error(`${source}: tokens[${i}].deviceId must be a non-empty string`);
    }
    if (t.role !== "device" && t.role !== "agent") {
      throw new Error(`${source}: tokens[${i}].role must be "device" or "agent"`);
    }
    return { token: t.token, deviceId: t.deviceId, role: t.role };
  });

  const seen = new Set<string>();
  for (const t of tokens) {
    if (seen.has(t.token)) throw new Error(`${source}: duplicate token for device ${t.deviceId}`);
    seen.add(t.token);
  }

  return {
    host: typeof o.host === "string" && o.host.length > 0 ? o.host : "127.0.0.1",
    port: typeof o.port === "number" && Number.isInteger(o.port) ? o.port : 8787,
    database,
    tokens,
  };
}

export function loadServerConfig(explicitPath?: string): { config: ServerConfig; path: string } {
  const candidates = explicitPath ? [explicitPath] : DEFAULT_CONFIG_PATHS;
  for (const path of candidates) {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    return { config: parseServerConfig(JSON.parse(text), path), path };
  }
  throw new Error(
    `no server config found (looked at: ${candidates.join(", ")}). ` +
      `Copy server/config.example.json and set FERRY_SERVER_CONFIG.`,
  );
}
