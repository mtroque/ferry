#!/usr/bin/env bun
/**
 * The standalone entry: Bun serving the same app on a VPS or a laptop.
 *
 * Kept deliberately, even though production is Vercel now. It is how the server is run
 * locally against a real SQLite file, and it is what makes "move back to a VPS" a
 * configuration change rather than a rewrite — see docs/alt-deploy-vps.md.
 */
import { createApp, SERVER_VERSION } from "./app.js";
import { configFromEnv } from "./config.js";
import { openStore } from "./storage/index.js";

const config = configFromEnv(process.env);
const store = await openStore(config.storage);

// A standalone server owns its own schema; the Vercel deploy runs migrations as a
// separate, explicit step instead.
const report = await store.migrate();
if (report.applied.length > 0) {
  console.log(`[ferry-server] applied migrations: ${report.applied.join(", ")}`);
}

const app = createApp(store, config);
const server = Bun.serve({ hostname: config.host, port: config.port, fetch: app.fetch });

console.log(
  `[ferry-server] ${SERVER_VERSION} listening on http://${config.host}:${config.port}\n` +
    `  storage: ${store.kind}\n` +
    `  devices: ${await store.deviceCount()} enrolled`,
);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    console.log(`[ferry-server] ${signal}, shutting down`);
    await server.stop(true);
    await store.close();
    process.exit(0);
  });
}
