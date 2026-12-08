#!/usr/bin/env bun
/**
 * Apply migrations. Idempotent: run it as often as you like.
 *
 *   # against production (Turso)
 *   FERRY_DB_URL=libsql://… FERRY_DB_AUTH_TOKEN=… bun run server/scripts/migrate.ts
 *
 *   # against a local file
 *   FERRY_SQLITE_PATH=./ferry.sqlite bun run server/scripts/migrate.ts
 *
 * Run from a laptop against the production database rather than from the function:
 * migrating on a cold start would mean every instance racing to alter the schema, and
 * a failed migration would present as a dead endpoint instead of a failed command.
 */
import { configFromEnv } from "../src/config.js";
import { openStore } from "../src/storage/index.js";

const config = configFromEnv(process.env);
const store = await openStore(config.storage);

try {
  const report = await store.migrate();
  console.log(`storage: ${store.kind}`);
  if (report.applied.length === 0) {
    console.log(`already up to date (${report.skipped.length} migration(s) in place)`);
  } else {
    for (const name of report.applied) console.log(`applied  ${name}`);
    for (const name of report.skipped) console.log(`skipped  ${name} (already applied)`);
  }
  console.log(`devices: ${await store.deviceCount()}, episodes: ${await store.episodeCount()}`);
} finally {
  await store.close();
}
