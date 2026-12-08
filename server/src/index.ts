/**
 * The Vercel entry.
 *
 * Vercel's Hono support looks for a default-exported Hono app at `src/index.ts`, so
 * this file is deliberately nothing but wiring: read the environment, open the Turso
 * client, hand both to the runtime-agnostic `createApp`. There is no `listen`, no port
 * and no signal handling here — the platform owns all three.
 *
 * Everything that could have an opinion lives in `app.ts`, which is why the same app
 * also runs under `standalone.ts` on a VPS and under `bun test` with no network.
 */
import { createApp } from "./app.ts";
import { ConfigError, configFromEnv } from "./config.ts";
import { openLibsql } from "./storage/libsql.ts";
import { FerryStore } from "./storage/store.ts";

const config = configFromEnv(process.env);

if (config.storage.kind !== "libsql") {
  // Falling back to a local file in a serverless function would "work" and then lose
  // every write when the instance recycled, which is far worse than refusing to boot.
  throw new ConfigError(
    "the Vercel entry requires FERRY_DB_URL (Turso). " +
      "Set it with: vercel env add FERRY_DB_URL production",
  );
}

// Created once per instance and reused by every invocation a warm function serves.
const store = new FerryStore(openLibsql(config.storage));

export default createApp(store, config);
