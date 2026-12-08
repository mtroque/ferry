/**
 * The seam between ferry's storage logic and whatever database is underneath.
 *
 * It is deliberately tiny — execute, interactive transaction, close — because that is
 * all the store needs, and because every method here has to be implementable on both
 * sides: `@libsql/client` talking to Turso over HTTP, and `bun:sqlite` talking to a
 * local file or `:memory:`.
 *
 * Both are SQLite, which is the entire point of the database choice (see
 * docs/decisions.md): the SQL below is not translated, parameterised by dialect or
 * generated. The statements the tests run are byte-for-byte the statements production
 * runs, and the tests need no network.
 */

export type DbValue = string | number | bigint | Uint8Array | null;

export interface DbRow {
  [column: string]: DbValue;
}

export interface DbResult {
  rows: DbRow[];
  rowsAffected: number;
  lastInsertRowid: bigint | null;
}

export interface DbExecutor {
  execute(sql: string, args?: DbValue[]): Promise<DbResult>;
}

export interface Db extends DbExecutor {
  /**
   * Run `fn` inside a write transaction that is serialized against other writers.
   *
   * ferry's merge rules are read-then-write (read the stored state, fold the event,
   * write the result), so a batch of independent statements is not enough: two devices
   * syncing the same episode at the same time would read the same row and one would
   * lose. Both drivers therefore take a write lock for the duration — `BEGIN IMMEDIATE`
   * on SQLite, an interactive write transaction on libSQL.
   */
  transaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  /** Named in /health, so a deploy pointed at the wrong database is obvious. */
  readonly kind: string;
}

/**
 * Narrowing helpers.
 *
 * They take `DbValue | undefined` rather than `DbValue` because a row is an index
 * signature: asking for a column the query did not select is a `undefined` at runtime
 * whatever the types say, and a storage layer is the wrong place to throw over it.
 */

export function asText(value: DbValue | undefined): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  return String(value);
}

export function asInt(value: DbValue | undefined): number {
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string") return Number(value);
  return 0;
}

export function asNullableInt(value: DbValue | undefined): number | null {
  return value === null || value === undefined ? null : asInt(value);
}

export function asBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value === null || value === undefined) return new Uint8Array(0);
  // bun:sqlite hands back an ArrayBuffer for BLOB columns in some versions.
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (typeof value === "string") return new TextEncoder().encode(value);
  throw new Error("expected a BLOB column");
}
