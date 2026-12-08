/**
 * The Vercel entry, at the repo root.
 *
 * It lives here rather than in `server/` because of how a CLI deploy chooses what to
 * upload: it uploads the directory it is run from. Deploying from `server/` left the
 * workspace root behind — no `bun.lock` and no `packages/shared` — so the remote build
 * fell back to npm and died on `workspace:*`. Deploying from the repo root uploads the
 * whole workspace, which means the entry Vercel looks for has to be here too.
 *
 * Everything of substance is still in `server/`: this file reads the environment, opens
 * the Turso client and hands both to the runtime-agnostic `createApp`. There is no
 * `listen`, no port and no signal handling — the platform owns all three.
 *
 * `server/src/standalone.ts` is the equivalent entry for Bun on a VPS, and
 * `server/src/index.ts` is the same wiring for a deployment whose Root Directory is
 * `server/`. All three serve the identical app object.
 */
import { Hono } from "hono";
import { createApp, type Env } from "./server/src/app.js";
import { ConfigError, configFromEnv } from "./server/src/config.js";
import { openLibsql } from "./server/src/storage/libsql.js";
import { FerryStore } from "./server/src/storage/store.js";

/**
 * The environment, without depending on a global type package.
 *
 * Vercel typechecks this entry with its own compiler options, which include neither
 * Bun's nor Node's global types, so a bare `process.env` does not compile there even
 * though it compiles under the repo's own tsconfig. Reaching through `globalThis` is
 * true on every runtime that could load this file, and an absent `process` degrades to
 * an empty environment - which `configFromEnv` then rejects with a message that says
 * which variable is missing.
 */
const env =
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};

const config = configFromEnv(env);

if (config.storage.kind !== "libsql") {
  // Falling back to a local file in a serverless function would "work" and then lose
  // every write when the instance recycled, which is far worse than refusing to boot.
  throw new ConfigError(
    "the Vercel entry requires a Turso database. Either connect the Marketplace " +
      "integration (which sets TURSO_DATABASE_URL), or set FERRY_DB_URL yourself.",
  );
}

// Created once per instance and reused by every invocation a warm function serves.
const store = new FerryStore(openLibsql(config.storage));

// The instance is constructed here rather than inside `createApp` because Vercel
// detects the framework by finding an entry that imports `hono` itself.
export default createApp(store, config, { app: new Hono<Env>() });
