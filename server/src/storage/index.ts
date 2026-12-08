/**
 * Opening the right driver for the environment.
 *
 * The SQLite driver is imported dynamically because the Vercel function runs on Node
 * and must never resolve a `bun:` specifier — a static import would break the bundle
 * even on a code path that is never taken.
 */
import type { StorageConfig } from "../config.ts";
import type { Db } from "./driver.ts";
import { openLibsql } from "./libsql.ts";
import { FerryStore } from "./store.ts";

export async function openDb(config: StorageConfig): Promise<Db> {
  if (config.kind === "libsql") {
    return openLibsql({ url: config.url, authToken: config.authToken });
  }
  const { openSqlite } = await import("./sqlite.ts");
  return openSqlite({ path: config.path });
}

export async function openStore(config: StorageConfig): Promise<FerryStore> {
  return new FerryStore(await openDb(config));
}

export { FerryStore } from "./store.ts";
export * from "./driver.ts";
