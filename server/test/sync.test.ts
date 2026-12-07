import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createApp } from "../src/app.ts";
import { parseServerConfig, type ServerConfig } from "../src/config.ts";
import { FerryDb } from "../src/db.ts";
import type { CatalogEpisodeInput, SyncEvent, SyncResponse } from "@ferry/shared";

const DEVICE_TOKEN = "device-token-0123456789abcdef";
const AGENT_TOKEN = "agent-token-0123456789abcdef";

const config: ServerConfig = parseServerConfig(
  {
    database: ":memory:",
    tokens: [
      { token: DEVICE_TOKEN, deviceId: "pixel-8", role: "device" },
      { token: AGENT_TOKEN, deviceId: "pc-agent", role: "agent" },
    ],
  },
  "test",
);

const id = (n: number) => String(n).padStart(2, "0").repeat(32);

let db: FerryDb;
let app: ReturnType<typeof createApp>;
let clock = 1_765_000_000_000;

beforeEach(() => {
  db = new FerryDb(":memory:");
  clock = 1_765_000_000_000;
  app = createApp(db, config, () => ++clock);
});
afterEach(() => db.close());

async function call(
  path: string,
  init: { body?: unknown; token?: string | null; method?: string } = {},
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const token = init.token === undefined ? DEVICE_TOKEN : init.token;
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await app.request(path, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await res.text();
  return { status: res.status, body: text.length > 0 ? JSON.parse(text) : null };
}

const sync = async (events: SyncEvent[], cursor = "0", token?: string | null) =>
  (await call("/sync", { body: { deviceId: "pixel-8", cursor, events }, token })) as {
    status: number;
    body: SyncResponse;
  };

const progress = (episodeId: string, positionMs: number, durationMs: number, at: number): SyncEvent => ({
  type: "progress", episodeId, positionMs, durationMs, at, deviceId: "pixel-8",
});
const watched = (episodeId: string, at: number): SyncEvent => ({ type: "watched", episodeId, at });
const unwatched = (episodeId: string, at: number): SyncEvent => ({ type: "unwatched", episodeId, at });

const episode = (n: number, overrides: Partial<CatalogEpisodeInput> = {}): CatalogEpisodeInput => ({
  id: id(n),
  show: "One Pace",
  season: 4,
  episode: n,
  title: `Post-Enies Lobby 0${n}`,
  sizeBytes: 1_374_389_534,
  durationMs: 1_420_000,
  relPath: `One Pace/Season 04/One Pace - S04E0${n} - Post-Enies Lobby 0${n}.mkv`,
  artwork: { poster: "One Pace/Season 04/poster.jpg" },
  ...overrides,
});

describe("GET /health", () => {
  test("is unauthenticated and reports the service", async () => {
    const res = await call("/health", { token: null });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.service).toBe("ferry-server");
    expect(typeof res.body.time).toBe("number");
  });
});

describe("auth", () => {
  test("an unknown or missing token is 401", async () => {
    expect((await call("/catalog", { token: null })).status).toBe(401);
    expect((await call("/catalog", { token: "nope" })).status).toBe(401);
    expect((await call("/catalog", { token: `${DEVICE_TOKEN}x` })).status).toBe(401);
  });

  test("a device token may sync and read", async () => {
    expect((await call("/catalog")).status).toBe(200);
    expect((await call("/state")).status).toBe(200);
    expect((await sync([])).status).toBe(200);
  });

  test("a device token may not write the catalog", async () => {
    const res = await call("/catalog/episodes", { body: { episodes: [episode(1)] } });
    expect(res.status).toBe(403);
    expect((await call("/catalog")).body.episodes).toHaveLength(0);
  });

  test("an agent token may write the catalog", async () => {
    const res = await call("/catalog/episodes", { body: { episodes: [episode(1)] }, token: AGENT_TOKEN });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ upserted: 1, unchanged: 0 });
  });
});

describe("POST /sync: progress merge", () => {
  test("applies an event and returns the resulting state", async () => {
    const res = await sync([progress(id(1), 913_000, 1_420_000, 100)]);
    expect(res.status).toBe(200);
    expect(res.body.changes).toHaveLength(1);
    const change = res.body.changes[0]!;
    expect(change.kind).toBe("state");
    if (change.kind === "state") {
      expect(change.state.positionMs).toBe(913_000);
      expect(change.state.watched).toBe(false);
    }
    expect(res.body.cursor).toBe("1");
  });

  test("last-write-wins across separate pushes, regardless of arrival order", async () => {
    await sync([progress(id(1), 900_000, 1_420_000, 200)]);
    await sync([progress(id(1), 10_000, 1_420_000, 100)]);
    const state = db.getState(id(1))!;
    expect(state.positionMs).toBe(900_000);
    expect(state.at).toBe(200);
  });

  test("out-of-order events inside one batch converge", async () => {
    await sync([
      progress(id(1), 10_000, 1_420_000, 100),
      progress(id(1), 900_000, 1_420_000, 300),
      progress(id(1), 500_000, 1_420_000, 200),
    ]);
    expect(db.getState(id(1))!.positionMs).toBe(900_000);
  });

  test("a re-flushed duplicate batch appends no new change row", async () => {
    const events = [progress(id(1), 900_000, 1_420_000, 200), watched(id(2), 300)];
    const first = await sync(events);
    expect(first.body.cursor).toBe("2");

    const second = await sync(events, first.body.cursor);
    // Nothing changed, so the cursor does not move and the client gets no changes.
    expect(second.body.cursor).toBe("2");
    expect(second.body.changes).toHaveLength(0);
  });

  test("one change row per episode no matter how many events touched it", async () => {
    const res = await sync([
      progress(id(1), 1_000, 1_420_000, 100),
      progress(id(1), 2_000, 1_420_000, 200),
      progress(id(1), 3_000, 1_420_000, 300),
    ]);
    expect(res.body.cursor).toBe("1");
    expect(db.getState(id(1))!.positionMs).toBe(3_000);
  });

  test("crossing 90% also marks the episode watched", async () => {
    await sync([progress(id(1), 1_278_000, 1_420_000, 100)]);
    const state = db.getState(id(1))!;
    expect(state.watched).toBe(true);
    expect(state.watchedAt).toBe(100);
  });

  test("watched stays watched until an explicit newer unwatched", async () => {
    await sync([watched(id(1), 100)]);
    await sync([unwatched(id(1), 50)]);
    expect(db.getState(id(1))!.watched).toBe(true);
    await sync([unwatched(id(1), 200)]);
    expect(db.getState(id(1))!.watched).toBe(false);
  });

  test("state survives for an episode the catalog has never seen", async () => {
    await sync([watched(id(7), 100)]);
    expect(db.getState(id(7))!.watched).toBe(true);
    expect(db.getEpisode(id(7))).toBeNull();
  });
});

describe("POST /sync: the change feed", () => {
  test("cursor 0 replays everything; a later cursor returns only what is new", async () => {
    await call("/catalog/episodes", { body: { episodes: [episode(1), episode(2)] }, token: AGENT_TOKEN });
    const all = await sync([]);
    expect(all.body.changes.map((c) => c.kind)).toEqual(["catalog", "catalog"]);

    const after = await sync([watched(id(1), 100)], all.body.cursor);
    expect(after.body.changes).toHaveLength(1);
    expect(after.body.changes[0]!.kind).toBe("state");
  });

  test("changes are ordered by seq and collapse to one row per episode and kind", async () => {
    await sync([progress(id(1), 1_000, 1_420_000, 100)]);
    await sync([progress(id(1), 2_000, 1_420_000, 200)]);
    await sync([progress(id(2), 3_000, 1_420_000, 300)]);

    const res = await sync([], "0");
    expect(res.body.changes).toHaveLength(2);
    const seqs = res.body.changes.map((c) => c.seq);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
    const first = res.body.changes.find((c) => c.episodeId === id(1))!;
    expect(first.kind === "state" && first.state.positionMs).toBe(2_000);
  });

  test("the device's own changes are echoed back", async () => {
    const res = await sync([watched(id(1), 100)]);
    expect(res.body.changes.map((c) => c.episodeId)).toEqual([id(1)]);
  });

  test("a week offline catches up in one call", async () => {
    for (let day = 0; day < 7; day++) {
      await sync([progress(id(1), 1_000 * day, 1_420_000, 100 + day)]);
    }
    const res = await sync([], "0");
    expect(res.body.changes).toHaveLength(1);
  });
});

describe("POST /sync: validation", () => {
  test.each([
    ["a non-array events field", { deviceId: "d", cursor: "0", events: {} }, 400],
    ["a non-numeric cursor", { deviceId: "d", cursor: "abc", events: [] }, 400],
    ["an unknown event type", { deviceId: "d", cursor: "0", events: [{ type: "deleted", episodeId: id(1), at: 1 }] }, 400],
    ["a bad episode id", { deviceId: "d", cursor: "0", events: [{ type: "watched", episodeId: "x", at: 1 }] }, 400],
  ])("rejects %s", async (_label, body, status) => {
    expect((await call("/sync", { body })).status).toBe(status);
  });

  test("rejects more than 5000 events with 413", async () => {
    const events = Array.from({ length: 5001 }, (_, i) => watched(id(1), i + 1));
    const res = await call("/sync", { body: { deviceId: "d", cursor: "0", events } });
    expect(res.status).toBe(413);
  });

  test("a rejected batch applies nothing", async () => {
    const res = await call("/sync", {
      body: {
        deviceId: "d",
        cursor: "0",
        events: [watched(id(1), 100), { type: "watched", episodeId: "bad", at: 1 }],
      },
    });
    expect(res.status).toBe(400);
    expect(db.getState(id(1))).toBeNull();
  });

  test("ignores unknown fields on an event", async () => {
    const res = await call("/sync", {
      body: {
        deviceId: "d",
        cursor: "0",
        events: [{ ...watched(id(1), 100), futureField: "whatever" }],
      },
    });
    expect(res.status).toBe(200);
    expect(db.getState(id(1))!.watched).toBe(true);
  });
});

describe("catalog", () => {
  test("re-registering unchanged episodes emits no change rows", async () => {
    await call("/catalog/episodes", { body: { episodes: [episode(1)] }, token: AGENT_TOKEN });
    const cursorAfterFirst = String(db.latestSeq());
    const again = await call("/catalog/episodes", { body: { episodes: [episode(1)] }, token: AGENT_TOKEN });
    expect(again.body).toEqual({ upserted: 0, unchanged: 1 });
    expect((await sync([], cursorAfterFirst)).body.changes).toHaveLength(0);
  });

  test("a changed field re-registers and emits a change", async () => {
    await call("/catalog/episodes", { body: { episodes: [episode(1)] }, token: AGENT_TOKEN });
    const cursor = String(db.latestSeq());
    const renamed = episode(1, { relPath: "One Pace/Season 04/renamed.mkv" });
    expect((await call("/catalog/episodes", { body: { episodes: [renamed] }, token: AGENT_TOKEN })).body)
      .toEqual({ upserted: 1, unchanged: 0 });
    const changes = (await sync([], cursor)).body.changes;
    expect(changes).toHaveLength(1);
    expect(changes[0]!.kind === "catalog" && changes[0]!.episode.relPath).toBe(
      "One Pace/Season 04/renamed.mkv",
    );
  });

  test("renaming a file keeps its progress, because the ID is content-derived", async () => {
    await call("/catalog/episodes", { body: { episodes: [episode(1)] }, token: AGENT_TOKEN });
    await sync([progress(id(1), 500_000, 1_420_000, 100)]);
    await call("/catalog/episodes", {
      body: { episodes: [episode(1, { relPath: "One Pace/Season 04/totally different name.mkv" })] },
      token: AGENT_TOKEN,
    });
    expect(db.getState(id(1))!.positionMs).toBe(500_000);
  });

  test("marking removed keeps state and flips availableOnPc", async () => {
    await call("/catalog/episodes", { body: { episodes: [episode(1)] }, token: AGENT_TOKEN });
    await sync([watched(id(1), 100)]);
    const res = await call("/catalog/removed", { body: { episodeIds: [id(1)] }, token: AGENT_TOKEN });
    expect(res.body).toEqual({ removed: 1, unknown: [] });

    const row = db.getEpisode(id(1))!;
    expect(row.availableOnPc).toBe(false);
    expect(row.removedAt).not.toBeNull();
    expect(db.getState(id(1))!.watched).toBe(true);
  });

  test("re-registering a removed episode clears removedAt", async () => {
    await call("/catalog/episodes", { body: { episodes: [episode(1)] }, token: AGENT_TOKEN });
    await call("/catalog/removed", { body: { episodeIds: [id(1)] }, token: AGENT_TOKEN });
    await call("/catalog/episodes", { body: { episodes: [episode(1)] }, token: AGENT_TOKEN });
    const row = db.getEpisode(id(1))!;
    expect(row.availableOnPc).toBe(true);
    expect(row.removedAt).toBeNull();
  });

  test("removing an unknown episode reports it instead of failing", async () => {
    const res = await call("/catalog/removed", { body: { episodeIds: [id(9)] }, token: AGENT_TOKEN });
    expect(res.body).toEqual({ removed: 0, unknown: [id(9)] });
  });

  test("GET /catalog includes removed episodes", async () => {
    await call("/catalog/episodes", { body: { episodes: [episode(1), episode(2)] }, token: AGENT_TOKEN });
    await call("/catalog/removed", { body: { episodeIds: [id(1)] }, token: AGENT_TOKEN });
    const res = await call("/catalog");
    expect(res.body.episodes).toHaveLength(2);
    expect(res.body.episodes.filter((e: any) => e.availableOnPc)).toHaveLength(1);
  });

  test("GET /state is the fresh snapshot cleanup relies on", async () => {
    await sync([watched(id(1), 100), progress(id(2), 1_000, 1_420_000, 100)]);
    const res = await call("/state");
    expect(res.body.states).toHaveLength(2);
    expect(res.body.states.find((s: any) => s.episodeId === id(1)).watched).toBe(true);
  });

  test.each([
    ["a bad id", { episodes: [{ ...episode(1), id: "nope" }] }],
    ["a missing title", { episodes: [{ ...episode(1), title: "" }] }],
    ["a negative season", { episodes: [{ ...episode(1), season: -1 }] }],
    ["a non-array payload", { episodes: {} }],
  ])("rejects %s", async (_label, body) => {
    expect((await call("/catalog/episodes", { body, token: AGENT_TOKEN })).status).toBe(400);
  });
});

describe("config parsing", () => {
  test("rejects a short token, a bad role and duplicates", () => {
    expect(() => parseServerConfig({ database: "x", tokens: [{ token: "short", deviceId: "d", role: "device" }] }, "t")).toThrow();
    expect(() => parseServerConfig({ database: "x", tokens: [{ token: DEVICE_TOKEN, deviceId: "d", role: "root" }] }, "t")).toThrow();
    expect(() =>
      parseServerConfig(
        {
          database: "x",
          tokens: [
            { token: DEVICE_TOKEN, deviceId: "a", role: "device" },
            { token: DEVICE_TOKEN, deviceId: "b", role: "agent" },
          ],
        },
        "t",
      ),
    ).toThrow(/duplicate token/);
  });

  test("defaults the bind address to localhost", () => {
    const parsed = parseServerConfig(
      { database: "x", tokens: [{ token: DEVICE_TOKEN, deviceId: "d", role: "device" }] },
      "t",
    );
    expect(parsed.host).toBe("127.0.0.1");
    expect(parsed.port).toBe(8787);
  });
});
