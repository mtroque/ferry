/**
 * Server config, from the environment.
 *
 * The VPS build read a JSON file because that is where the bearer tokens lived. There
 * are no tokens in config any more — credentials are rows in the database, created by
 * `scripts/provision-device.ts` or by enrollment — so all that is left is which
 * database to talk to, and a serverless function gets that from environment variables.
 *
 * Nothing here is a secret except `FERRY_DB_AUTH_TOKEN`, which is set with
 * `vercel env add` and never printed.
 */
import { RATE_LIMIT_PER_MINUTE } from "./shared.js";

export type StorageConfig =
  | { kind: "libsql"; url: string; authToken: string }
  | { kind: "sqlite"; path: string };

export interface ServerConfig {
  storage: StorageConfig;
  rateLimitPerMinute: number;
  /** Bind address for the standalone entry. Ignored on Vercel. */
  host: string;
  port: number;
}

export interface EnvLike {
  [key: string]: string | undefined;
}

export class ConfigError extends Error {}

/**
 * Resolve storage from the environment.
 *
 * Three sources, in order:
 *
 *   1. `FERRY_DB_URL` / `FERRY_DB_AUTH_TOKEN` — the explicit override. This is what the
 *      migration and provisioning scripts are run with, and what a hand-provisioned
 *      Turso database uses.
 *   2. `TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN` — set and *owned* by the Vercel
 *      Marketplace integration. Read directly rather than copied into the names above,
 *      because the integration rotates them: a copy would keep working right up until
 *      the rotation, then fail with an opaque 401 from Turso.
 *   3. `FERRY_SQLITE_PATH` — a local file, for tests and the VPS deployment.
 *
 * One of them has to be present. Guessing a default database is how you discover you
 * have been writing progress to a file in /tmp.
 */
export function storageFromEnv(env: EnvLike): StorageConfig {
  const url = env.FERRY_DB_URL?.trim() || env.TURSO_DATABASE_URL?.trim();
  const sqlitePath = env.FERRY_SQLITE_PATH?.trim();

  if (url && url.length > 0) {
    const authToken =
      env.FERRY_DB_AUTH_TOKEN?.trim() || env.TURSO_AUTH_TOKEN?.trim() || "";
    // A local `file:` or `http://127.0.0.1` libsql URL legitimately has no token; a
    // remote one without a token is a misconfiguration that would otherwise surface as
    // an opaque 401 from Turso.
    const isLocal = url.startsWith("file:") || /^(libsql|https?):\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(url);
    if (!isLocal && authToken.length === 0) {
      throw new ConfigError(
        "a remote database URL is set but no auth token is " +
          "(FERRY_DB_AUTH_TOKEN, or TURSO_AUTH_TOKEN from the Vercel integration)",
      );
    }
    return { kind: "libsql", url, authToken };
  }

  if (sqlitePath && sqlitePath.length > 0) {
    return { kind: "sqlite", path: sqlitePath };
  }

  throw new ConfigError(
    "no database configured: set FERRY_DB_URL (+ FERRY_DB_AUTH_TOKEN), or let the " +
      "Vercel Turso integration provide TURSO_DATABASE_URL (+ TURSO_AUTH_TOKEN), " +
      "or set FERRY_SQLITE_PATH for a local file",
  );
}

export function configFromEnv(env: EnvLike): ServerConfig {
  const rate = Number(env.FERRY_RATE_LIMIT_PER_MINUTE ?? "");
  const port = Number(env.PORT ?? env.FERRY_PORT ?? "");
  return {
    storage: storageFromEnv(env),
    rateLimitPerMinute:
      Number.isInteger(rate) && rate > 0 ? rate : RATE_LIMIT_PER_MINUTE,
    host: env.FERRY_HOST?.trim() || "127.0.0.1",
    port: Number.isInteger(port) && port > 0 ? port : 8787,
  };
}
