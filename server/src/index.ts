#!/usr/bin/env bun
/**
 * ferry-server entry point. Binds to 127.0.0.1 by default; the tailnet reaches it
 * through `tailscale serve` (see deploy/).
 */
import { createApp, SERVER_VERSION } from "./app.ts";
import { loadServerConfig } from "./config.ts";
import { FerryDb } from "./db.ts";

const { config, path } = loadServerConfig(process.argv[2]);
const db = new FerryDb(config.database);
const app = createApp(db, config);

const server = Bun.serve({ hostname: config.host, port: config.port, fetch: app.fetch });

console.log(
  `[ferry-server] ${SERVER_VERSION} listening on http://${config.host}:${config.port}\n` +
    `  config:   ${path}\n` +
    `  database: ${config.database}\n` +
    `  devices:  ${config.tokens.map((t) => `${t.deviceId} (${t.role})`).join(", ")}`,
);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    console.log(`[ferry-server] ${signal}, shutting down`);
    void server.stop(true);
    db.close();
    process.exit(0);
  });
}
