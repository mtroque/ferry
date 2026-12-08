/**
 * Test fixtures.
 *
 * Everything runs against the local SQLite driver on `:memory:` — no network, no Turso
 * credentials, no containers. That is the main reason the database choice went the way
 * it did: the store under test is the same code, running the same SQL, as production.
 */
import { mintCredential } from "../src/auth.js";
import { createApp } from "../src/app.js";
import type { ServerConfig } from "../src/config.js";
import { openSqlite } from "../src/storage/sqlite.js";
import { FerryStore } from "../src/storage/store.js";
import { RATE_LIMIT_PER_MINUTE } from "@ferry/shared";

export const TEST_CONFIG: ServerConfig = {
  storage: { kind: "sqlite", path: ":memory:" },
  rateLimitPerMinute: RATE_LIMIT_PER_MINUTE,
  host: "127.0.0.1",
  port: 0,
};

export async function makeStore(): Promise<FerryStore> {
  const store = new FerryStore(openSqlite({ path: ":memory:" }));
  await store.migrate();
  return store;
}

export interface Harness {
  store: FerryStore;
  app: ReturnType<typeof createApp>;
  /** Plaintext tokens, which only ever exist in memory in a test. */
  tokens: Record<string, string>;
  /** Every line the app logged, so a test can assert no secret reached it. */
  logs: string[];
  tick: () => number;
  close: () => Promise<void>;
  call: (path: string, init?: CallInit) => Promise<{ status: number; body: any; res: Response }>;
}

export interface CallInit {
  method?: string;
  body?: unknown;
  /** Raw body, for the artwork endpoints. `null` token means "send no header". */
  raw?: Uint8Array | string;
  token?: string | null;
  headers?: Record<string, string>;
}

/**
 * A server with three enrolled devices: the agent, the phone and the tablet — the real
 * deployment, so "revoke the phone and check the tablet still works" is expressible.
 */
export async function makeHarness(
  options: { config?: Partial<ServerConfig> } = {},
): Promise<Harness> {
  const store = await makeStore();
  const config: ServerConfig = { ...TEST_CONFIG, ...options.config };

  let clock = 1_765_000_000_000;
  const tick = () => ++clock;
  const logs: string[] = [];

  const tokens: Record<string, string> = {};
  for (const [id, role] of [
    ["pc-agent", "agent"],
    ["ferry-phone", "device"],
    ["ferry-tablet", "device"],
  ] as const) {
    const credential = mintCredential(id);
    // A distinct timestamp each, so `ORDER BY created_at, id` reflects the order they
    // were really enrolled in rather than collapsing to alphabetical.
    await store.createDevice({
      id,
      name: id,
      role,
      tokenHash: credential.tokenHash,
      now: tick(),
    });
    tokens[id] = credential.token;
  }

  const app = createApp(store, config, { now: tick, log: (line) => logs.push(line) });

  const call = async (path: string, init: CallInit = {}) => {
    const headers: Record<string, string> = { ...init.headers };
    const token = init.token === undefined ? tokens["ferry-phone"]! : init.token;
    if (token) headers.authorization = `Bearer ${token}`;

    let body: string | Uint8Array | undefined;
    if (init.raw !== undefined) {
      body = init.raw;
    } else if (init.body !== undefined) {
      headers["content-type"] ??= "application/json";
      body = JSON.stringify(init.body);
    }

    const res = await app.request(path, {
      method: init.method ?? (body === undefined ? "GET" : "POST"),
      headers,
      body: body as never,
    });
    const text = await res.clone().text();
    let parsed: unknown = null;
    try {
      parsed = text.length > 0 ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    return { status: res.status, body: parsed as any, res };
  };

  return {
    store,
    app,
    tokens,
    logs,
    tick,
    call,
    close: () => store.close(),
  };
}

/** Deterministic, distinct, well-formed episode ids. */
export const id = (n: number) => String(n).padStart(2, "0").repeat(32);

export function episode(n: number, over: Partial<Record<string, unknown>> = {}) {
  return {
    id: id(n),
    show: "One Piece",
    season: 1,
    episode: n,
    title: `Episode ${n}`,
    sizeBytes: 1_000_000 + n,
    durationMs: 1_420_000,
    relPath: `One Piece/Season 01/One Piece - S01E${String(n).padStart(2, "0")}.mkv`,
    artwork: {},
    ...over,
  };
}
