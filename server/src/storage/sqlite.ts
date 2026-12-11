/**
 * The local SQLite driver: `bun:sqlite` over a file or `:memory:`.
 *
 * Two jobs. It is what the whole test suite runs against — no network, no credentials,
 * no fixtures to provision — and it is what the standalone VPS entry uses, which is how
 * "a VPS stays possible later" stays true rather than aspirational.
 *
 * It is imported lazily (see ./index.ts) because the Vercel function runs on Node and
 * must never resolve a `bun:` specifier.
 */
import { Database } from "bun:sqlite";
import type { Db, DbExecutor, DbResult, DbValue } from "./driver.js";

/** SELECT-shaped and RETURNING statements return rows; everything else returns a row count. */
function isQuery(sql: string): boolean {
  return /^\s*(select|with|pragma)\b/i.test(sql) || /\breturning\b/i.test(sql);
}

export interface SqliteOptions {
  /** ":memory:" for tests, a path for a VPS. */
  path: string;
}

export function openSqlite(options: SqliteOptions): Db {
  const db = new Database(options.path, { create: true });

  if (options.path !== ":memory:") {
    // WAL + NORMAL: the worst case is losing the last few seconds of progress on a
    // hard kill, against a real write-rate gain on a cheap disk.
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
  }
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA foreign_keys = ON");

  const run = (sql: string, args: DbValue[] = []): DbResult => {
    const statement = db.prepare(sql);
    if (isQuery(sql)) {
      return {
        rows: statement.all(...(args as never[])) as DbResult["rows"],
        rowsAffected: 0,
        lastInsertRowid: null,
      };
    }
    const result = statement.run(...(args as never[]));
    return {
      rows: [],
      rowsAffected: Number(result.changes),
      lastInsertRowid: result.lastInsertRowid === undefined ? null : BigInt(result.lastInsertRowid),
    };
  };

  const executor: DbExecutor = { execute: async (sql, args) => run(sql, args) };

  // `bun:sqlite` is synchronous but the callback passed to transaction() is not, so
  // two overlapping transactions would interleave their BEGIN/COMMIT. Serializing them
  // in-process is both the fix and a faithful model of what libSQL does server-side.
  let tail: Promise<unknown> = Promise.resolve();

  return {
    kind: `sqlite(${options.path})`,
    // Queue top-level statements behind any open async transaction so an execute()
    // cannot interleave inside another caller's BEGIN IMMEDIATE .. COMMIT on the same
    // connection. Inside a transaction, `tx.execute` uses `executor` directly.
    execute: (sql, args) => {
      const next = tail.then(() => run(sql, args));
      tail = next.catch(() => undefined);
      return next;
    },
    transaction: <T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> => {
      const next = tail.then(async () => {
        // IMMEDIATE takes the write lock up front, so a read-then-write merge cannot
        // lose to another writer that commits in between.
        run("BEGIN IMMEDIATE");
        try {
          const value = await fn(executor);
          run("COMMIT");
          return value;
        } catch (e) {
          try {
            run("ROLLBACK");
          } catch {
            // Already rolled back by SQLite; the original error is the useful one.
          }
          throw e;
        }
      });
      // The chain must survive a failed transaction, or every later one is poisoned.
      tail = next.catch(() => undefined);
      return next;
    },
    close: async () => {
      db.close();
    },
  };
}
