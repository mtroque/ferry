/**
 * The Turso driver: `@libsql/client` over HTTP.
 *
 * Same SQLite dialect as the local driver, so nothing in the store changes shape here —
 * this file is only about getting statements onto the wire and rows back.
 *
 * The client is created once per module load and reused. A warm Vercel function keeps
 * it across invocations; a cold one pays a single TLS handshake. Both the function
 * (`sin1`) and the database group (`aws-ap-southeast-1`) are in Singapore, so a round
 * trip is single-digit milliseconds and an interactive transaction is affordable.
 */
import { createClient, type Client } from "@libsql/client";
import type { Db, DbExecutor, DbResult, DbValue } from "./driver.js";

export interface LibsqlOptions {
  url: string;
  authToken: string;
}

function toResult(result: {
  rows: unknown[];
  rowsAffected: number;
  lastInsertRowid?: bigint;
}): DbResult {
  return {
    // libSQL rows are array-like *and* keyed by column name; the store only ever reads
    // them by name.
    rows: result.rows as DbResult["rows"],
    rowsAffected: result.rowsAffected,
    lastInsertRowid: result.lastInsertRowid ?? null,
  };
}

export function openLibsql(options: LibsqlOptions): Db {
  const client: Client = createClient({ url: options.url, authToken: options.authToken });

  return {
    // The host, never the token: this string is returned by /health.
    kind: `libsql(${safeHost(options.url)})`,
    execute: async (sql, args = []) =>
      toResult(await client.execute({ sql, args: args as never[] })),
    transaction: async <T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> => {
      const tx = await client.transaction("write");
      try {
        const value = await fn({
          execute: async (sql, args = []) => toResult(await tx.execute({ sql, args: args as never[] })),
        });
        await tx.commit();
        return value;
      } catch (e) {
        try {
          await tx.rollback();
        } catch {
          // The original error is the one worth propagating.
        }
        throw e;
      } finally {
        // close() is safe whether or not the transaction already committed/rolled back.
        tx.close();
      }
    },
    close: async () => {
      client.close();
    },
  };
}

function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "invalid-url";
  }
}

export type { DbValue };
