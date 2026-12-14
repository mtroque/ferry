/**
 * The sync protocol, end to end through the HTTP surface.
 *
 * These are the same behaviours the VPS build guaranteed — last write wins by `at`,
 * watched is sticky, a change row only when state actually changes — re-asserted
 * against the new async store, plus the one thing the move added: a paged feed.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SyncEvent, SyncResponse } from "@ferry/shared";
import { episode, id, makeHarness, type Harness } from "./helpers.js";

let h: Harness;

beforeEach(async () => {
  h = await makeHarness();
});
afterEach(() => h.close());

const sync = async (events: SyncEvent[], cursor = "0", token?: string | null) =>
  (await h.call("/sync", { body: { deviceId: "ferry-phone", cursor, events }, token })) as {
    status: number;
    body: SyncResponse;
  };

const progress = (
  episodeId: string,
  positionMs: number,
  durationMs: number,
  at: number,
  deviceId = "ferry-phone",
): SyncEvent => ({ type: "progress", episodeId, positionMs, durationMs, at, deviceId });
const watched = (episodeId: string, at: number): SyncEvent => ({ type: "watched", episodeId, at });
const unwatched = (episodeId: string, at: number): SyncEvent => ({
  type: "unwatched",
  episodeId,
  at,
});

const register = (episodes: unknown[]) =>
  h.call("/catalog/episodes", { body: { episodes }, token: h.tokens["pc-agent"] });

const stateOf = (body: SyncResponse, episodeId: string) =>
  body.changes.find((c) => c.kind === "state" && c.episodeId === episodeId) as
    | Extract<SyncResponse["changes"][number], { kind: "state" }>
    | undefined;

describe("GET /health", () => {
  test("is unauthenticated and names the service", async () => {
    const res = await h.call("/health", { token: null });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.service).toBe("ferry-server");
  });

  test("does not leak which database the deploy is pointed at", async () => {
    // The storage string carries a hostname; a stranger hitting the liveness probe has
    // no business learning it.
    const res = await h.call("/health", { token: null });
    expect(JSON.stringify(res.body)).not.toContain("sqlite");
    expect(res.body.storage).toBeUndefined();
  });
});

describe("POST /sync: progress merge", () => {
  test("applies an event and returns the resulting state", async () => {
    const res = await sync([progress(id(1), 913_000, 1_420_000, 1000)]);
    expect(res.status).toBe(200);
    const state = stateOf(res.body, id(1));
    expect(state?.state.positionMs).toBe(913_000);
    expect(state?.state.at).toBe(1000);
    expect(state?.state.watched).toBe(false);
  });

  test("last-write-wins by `at`, regardless of arrival order", async () => {
    await sync([progress(id(1), 900_000, 1_420_000, 2000)]);
    // An older event arriving later must not rewind the position.
    await sync([progress(id(1), 100_000, 1_420_000, 1000)]);
    const res = await sync([], "0");
    expect(stateOf(res.body, id(1))?.state.positionMs).toBe(900_000);
  });

  test("out-of-order events inside one batch converge on the newest", async () => {
    const res = await sync([
      progress(id(1), 100_000, 1_420_000, 1000),
      progress(id(1), 900_000, 1_420_000, 3000),
      progress(id(1), 500_000, 1_420_000, 2000),
    ]);
    expect(stateOf(res.body, id(1))?.state.positionMs).toBe(900_000);
  });

  test("a re-flushed duplicate batch appends no new change row", async () => {
    const batch = [progress(id(1), 900_000, 1_420_000, 2000)];
    const first = await sync(batch);
    const cursor = first.body.cursor;
    // Exactly what the phone does when a 2xx was lost on the way back.
    const again = await sync(batch, cursor);
    expect(again.body.changes).toHaveLength(0);
    expect(again.body.cursor).toBe(cursor);
  });

  test("one change row per episode no matter how many events touched it", async () => {
    const res = await sync([
      progress(id(1), 100_000, 1_420_000, 1000),
      progress(id(1), 200_000, 1_420_000, 2000),
      progress(id(1), 300_000, 1_420_000, 3000),
    ]);
    expect(res.body.changes.filter((c) => c.episodeId === id(1))).toHaveLength(1);
  });

  test("crossing 90% also marks the episode watched", async () => {
    const res = await sync([progress(id(1), 1_280_000, 1_420_000, 1000)]);
    expect(stateOf(res.body, id(1))?.state.watched).toBe(true);
  });

  test("watched stays watched until an explicit newer unwatched", async () => {
    await sync([watched(id(1), 1000)]);
    // Older than the watch: ignored.
    await sync([unwatched(id(1), 500)]);
    let res = await sync([], "0");
    expect(stateOf(res.body, id(1))?.state.watched).toBe(true);

    await sync([unwatched(id(1), 2000)]);
    res = await sync([], "0");
    expect(stateOf(res.body, id(1))?.state.watched).toBe(false);
  });

  test("state survives for an episode the catalog has never seen", async () => {
    const res = await sync([progress(id(9), 5000, 100_000, 1000)]);
    expect(stateOf(res.body, id(9))?.state.positionMs).toBe(5000);
  });
});

describe("POST /sync: two devices", () => {
  test("the tablet sees the phone's progress and vice versa", async () => {
    await register([episode(1)]);
    await sync([progress(id(1), 400_000, 1_420_000, 1000, "ferry-phone")]);

    const tablet = await h.call("/sync", {
      body: { deviceId: "ferry-tablet", cursor: "0", events: [] },
      token: h.tokens["ferry-tablet"],
    });
    const state = (tablet.body as SyncResponse).changes.find(
      (c) => c.kind === "state" && c.episodeId === id(1),
    );
    expect(state && "state" in state ? state.state.positionMs : 0).toBe(400_000);
  });

  test("a device's own changes are echoed back, which is how it confirms they landed", async () => {
    const res = await sync([watched(id(1), 1000)]);
    expect(res.body.changes.some((c) => c.episodeId === id(1))).toBe(true);
  });
});

describe("POST /sync: the paged change feed", () => {
  test("cursor 0 replays everything; a later cursor returns only what is new", async () => {
    await sync([progress(id(1), 1000, 100_000, 1000)]);
    const first = await sync([progress(id(2), 2000, 100_000, 2000)]);
    const fresh = await sync([], first.body.cursor);
    expect(fresh.body.changes).toHaveLength(0);
  });

  test("changes collapse to one row per episode and kind", async () => {
    await register([episode(1)]);
    await sync([progress(id(1), 1000, 100_000, 1000)]);
    await sync([progress(id(1), 2000, 100_000, 2000)]);
    const all = await sync([], "0");
    expect(all.body.changes.filter((c) => c.kind === "state" && c.episodeId === id(1))).toHaveLength(1);
    expect(all.body.changes.filter((c) => c.kind === "catalog" && c.episodeId === id(1))).toHaveLength(1);
  });

  test("the feed pages, and paging loses nothing", async () => {
    await register(Array.from({ length: 12 }, (_, i) => episode(i + 1)));

    // Driven straight at the store so the page size can be small enough to force
    // several pages without registering thousands of episodes. This is the loop every
    // client runs on `hasMore`.
    let cursor = 0;
    let pages = 0;
    const seen = new Set<string>();
    for (;;) {
      const page = await h.store.changesSince(cursor, 5);
      pages += 1;
      for (const change of page.changes) seen.add(`${change.kind}:${change.episodeId}`);
      expect(page.changes.length).toBeLessThanOrEqual(5);
      cursor = page.cursor;
      if (!page.hasMore) break;
      if (pages > 50) throw new Error("feed did not terminate");
    }
    expect(pages).toBe(3);
    expect(seen.size).toBe(12);
  });

  test("hasMore is false once a device is caught up", async () => {
    await register([episode(1)]);
    const page = await sync([], "0");
    expect(page.body.hasMore).toBe(false);
  });

  test("a week offline catches up, then goes quiet", async () => {
    await register([episode(1), episode(2)]);
    await sync([progress(id(1), 1000, 100_000, 1000), watched(id(2), 1100)]);

    let cursor = "0";
    let total = 0;
    for (;;) {
      const page = await sync([], cursor);
      total += page.body.changes.length;
      cursor = page.body.cursor;
      if (!page.body.hasMore) break;
    }
    expect(total).toBe(4); // two catalog rows, two state rows

    const quiet = await sync([], cursor);
    expect(quiet.body.changes).toHaveLength(0);
    expect(quiet.body.hasMore).toBe(false);
  });
});

describe("POST /sync: validation", () => {
  test("rejects an unknown event type rather than silently dropping it", async () => {
    const res = await h.call("/sync", {
      body: { deviceId: "ferry-phone", cursor: "0", events: [{ type: "sneeze", episodeId: id(1), at: 1 }] },
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_event");
  });

  test("rejects a bad cursor", async () => {
    const res = await h.call("/sync", {
      body: { deviceId: "ferry-phone", cursor: "abc", events: [] },
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("invalid_cursor");
  });

  test("rejects more than 5000 events with 413", async () => {
    const events = Array.from({ length: 5001 }, (_, i) => progress(id(1), i, 100_000, i + 1));
    const res = await sync(events);
    expect(res.status).toBe(413);
  });

  test("a rejected batch applies nothing", async () => {
    const res = await h.call("/sync", {
      body: {
        deviceId: "ferry-phone",
        cursor: "0",
        events: [progress(id(1), 500, 100_000, 1000), { type: "progress", episodeId: "nope", at: 1 }],
      },
    });
    expect(res.status).toBe(400);
    expect(await h.store.getState(id(1))).toBeNull();
  });

  test("ignores unknown fields on an event", async () => {
    const res = await h.call("/sync", {
      body: {
        deviceId: "ferry-phone",
        cursor: "0",
        events: [{ ...progress(id(1), 500, 100_000, 1000), fromTheFuture: true }],
      },
    });
    expect(res.status).toBe(200);
  });
});

describe("catalog", () => {
  test("re-registering unchanged episodes emits no change rows", async () => {
    await register([episode(1)]);
    const before = await h.store.latestSeq();
    const again = await register([episode(1)]);
    expect(again.body.unchanged).toBe(1);
    expect(await h.store.latestSeq()).toBe(before);
  });

  test("a changed field re-registers and emits a change", async () => {
    await register([episode(1)]);
    const res = await register([episode(1, { title: "A better title" })]);
    expect(res.body.upserted).toBe(1);
  });

  test("renaming a file keeps its progress, because the id is content-derived", async () => {
    await register([episode(1)]);
    await sync([progress(id(1), 400_000, 1_420_000, 1000)]);
    await register([episode(1, { relPath: "One Piece/Season 02/renamed.mkv", season: 2 })]);
    expect((await h.store.getState(id(1)))?.positionMs).toBe(400_000);
  });

  test("marking removed keeps state and flips availableOnPc", async () => {
    await register([episode(1)]);
    await sync([watched(id(1), 1000)]);
    const res = await h.call("/catalog/removed", {
      body: { episodeIds: [id(1)] },
      token: h.tokens["pc-agent"],
    });
    expect(res.body.removed).toBe(1);

    const stored = await h.store.getEpisode(id(1));
    expect(stored?.availableOnPc).toBe(false);
    expect(stored?.removedAt).not.toBeNull();
    // The whole rolling-window workflow depends on this.
    expect((await h.store.getState(id(1)))?.watched).toBe(true);
  });

  test("re-registering a removed episode clears removedAt", async () => {
    await register([episode(1)]);
    await h.call("/catalog/removed", { body: { episodeIds: [id(1)] }, token: h.tokens["pc-agent"] });
    await register([episode(1)]);
    expect((await h.store.getEpisode(id(1)))?.removedAt).toBeNull();
  });

  test("removing an unknown episode reports it instead of failing", async () => {
    const res = await h.call("/catalog/removed", {
      body: { episodeIds: [id(42)] },
      token: h.tokens["pc-agent"],
    });
    expect(res.status).toBe(200);
    expect(res.body.unknown).toEqual([id(42)]);
  });

  test("rejects a register batch over the cap", async () => {
    const episodes = Array.from({ length: 501 }, (_, i) => episode(i + 1));
    const res = await register(episodes);
    expect(res.status).toBe(413);
  });

  test("rejects artwork references that are not content hashes", async () => {
    const res = await register([episode(1, { artwork: { poster: "One Piece/poster.jpg" } })]);
    expect(res.status).toBe(400);
    expect(res.body.detail).toContain("artwork.poster");
  });

  test("defaults mediaType to series and round-trips movies", async () => {
    await register([
      episode(1),
      episode(2, { show: "MCU", mediaType: "movie", season: 0, episode: 1, title: "Iron Man (2008)" }),
    ]);

    const synced = await h.call("/sync", {
      body: { deviceId: "ferry-phone", cursor: "0", events: [] },
    });
    expect(synced.status).toBe(200);
    const changes = synced.body.changes as Array<{
      kind: string;
      episodeId: string;
      episode?: { mediaType: string };
    }>;
    const byId = new Map(
      changes.filter((c) => c.kind === "catalog" && c.episode).map((c) => [c.episodeId, c.episode!]),
    );
    expect(byId.get(id(1))?.mediaType).toBe("series");
    expect(byId.get(id(2))?.mediaType).toBe("movie");
  });

  test("rejects an invalid mediaType", async () => {
    const res = await register([episode(1, { mediaType: "podcast" as never })]);
    expect(res.status).toBe(400);
    expect(res.body.detail).toContain("mediaType");
  });
});

describe("POST /sync: playback preferences", () => {
  test("merges playback preferences across devices with last-write-wins", async () => {
    const phonePrefs = {
      speed: 1.25,
      audioLang: "jpn",
      subtitleLang: "eng",
      subtitlesEnabled: true,
      updatedAt: 2000,
    };
    const r1 = await h.call("/sync", {
      body: { deviceId: "ferry-phone", cursor: "0", events: [], preferences: phonePrefs },
    });
    expect(r1.status).toBe(200);
    expect(r1.body.preferences).toEqual(phonePrefs);

    // Tablet polling without sending preferences receives the phone's preferences.
    const r2 = await h.call("/sync", {
      body: { deviceId: "ferry-tablet", cursor: "0", events: [] },
      token: h.tokens["ferry-tablet"],
    });
    expect(r2.status).toBe(200);
    expect(r2.body.preferences).toEqual(phonePrefs);

    // Stale preferences do not overwrite newer ones.
    const stale = { ...phonePrefs, speed: 1.0, updatedAt: 1000 };
    const r3 = await h.call("/sync", {
      body: { deviceId: "ferry-tablet", cursor: "0", events: [], preferences: stale },
      token: h.tokens["ferry-tablet"],
    });
    expect(r3.status).toBe(200);
    expect(r3.body.preferences).toEqual(phonePrefs);

    // Newer preferences win.
    const newer = {
      speed: 1.5,
      audioLang: "eng",
      subtitleLang: null,
      subtitlesEnabled: false,
      updatedAt: 3000,
    };
    const r4 = await h.call("/sync", {
      body: { deviceId: "ferry-tablet", cursor: "0", events: [], preferences: newer },
      token: h.tokens["ferry-tablet"],
    });
    expect(r4.status).toBe(200);
    expect(r4.body.preferences).toEqual(newer);
  });

  test("merges per-series playback preferences independently across devices", async () => {
    const onePace = {
      speed: 1.25,
      audioLang: "jpn",
      subtitleLang: "eng",
      subtitlesEnabled: true,
      updatedAt: 2000,
    };
    const silo = {
      speed: 1.0,
      audioLang: "eng",
      subtitleLang: null,
      subtitlesEnabled: false,
      updatedAt: 2500,
    };

    const r1 = await h.call("/sync", {
      body: {
        deviceId: "ferry-phone",
        cursor: "0",
        events: [],
        showPreferences: { "One Pace": onePace },
      },
    });
    expect(r1.status).toBe(200);
    expect(r1.body.showPreferences).toEqual({ "One Pace": onePace });

    const r2 = await h.call("/sync", {
      body: {
        deviceId: "ferry-tablet",
        cursor: "0",
        events: [],
        showPreferences: { Silo: silo, "One Pace": { ...onePace, speed: 1.5, updatedAt: 1000 } },
      },
      token: h.tokens["ferry-tablet"],
    });
    expect(r2.status).toBe(200);
    // One Pace stays at 1.25 (newer timestamp 2000 > 1000); Silo is added independently.
    expect(r2.body.showPreferences).toEqual({
      "One Pace": onePace,
      Silo: silo,
    });
  });
});
