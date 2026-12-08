/**
 * The storage layer, driven directly rather than through HTTP.
 *
 * This is the suite that justifies the interface: it runs against the local SQLite
 * driver with no network, and every statement it executes is the statement production
 * executes against Turso.
 */
import { describe, expect, test } from "bun:test";
import { openSqlite } from "../src/storage/sqlite.ts";
import { DeviceIdTakenError, FerryStore } from "../src/storage/store.ts";
import { MIGRATIONS } from "../src/storage/schema.ts";
import { episode, id, makeStore } from "./helpers.ts";

describe("migrations", () => {
  test("a fresh database gets every migration", async () => {
    const store = new FerryStore(openSqlite({ path: ":memory:" }));
    const report = await store.migrate();
    expect(report.applied).toEqual(MIGRATIONS.map((m) => m.name));
    expect(report.skipped).toEqual([]);
    await store.close();
  });

  test("running the migrator again applies nothing", async () => {
    const store = new FerryStore(openSqlite({ path: ":memory:" }));
    await store.migrate();
    const second = await store.migrate();
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual(MIGRATIONS.map((m) => m.name));
    await store.close();
  });

  test("a third run is still a no-op, and the data survives", async () => {
    const store = await makeStore();
    await store.registerEpisodes([episode(1)], 1000);
    await store.migrate();
    await store.migrate();
    expect(await store.episodeCount()).toBe(1);
    await store.close();
  });
});

describe("transactions", () => {
  test("a failure inside a transaction rolls the whole thing back", async () => {
    const store = await makeStore();
    const db = (store as unknown as { db: ReturnType<typeof openSqlite> }).db;

    await expect(
      db.transaction(async (tx) => {
        await tx.execute("INSERT INTO artwork (id, bytes, byte_length, content_type, created_at) VALUES (?, ?, ?, ?, ?)", [
          "a".repeat(64),
          new Uint8Array([1, 2, 3]),
          3,
          "image/jpeg",
          1,
        ]);
        throw new Error("nope");
      }),
    ).rejects.toThrow("nope");

    expect(await store.getArtwork("a".repeat(64))).toBeNull();
    await store.close();
  });

  test("a failed transaction does not poison later ones", async () => {
    const store = await makeStore();
    const db = (store as unknown as { db: ReturnType<typeof openSqlite> }).db;
    await expect(db.transaction(async () => { throw new Error("first"); })).rejects.toThrow("first");
    // The in-process queue must keep draining after a rejection.
    await store.registerEpisodes([episode(2)], 1000);
    expect(await store.episodeCount()).toBe(1);
    await store.close();
  });
});

describe("catalog", () => {
  test("upsert reports changed and unchanged separately", async () => {
    const store = await makeStore();
    expect(await store.registerEpisodes([episode(1), episode(2)], 1000)).toEqual({
      upserted: 2,
      unchanged: 0,
    });
    expect(await store.registerEpisodes([episode(1), episode(2)], 2000)).toEqual({
      upserted: 0,
      unchanged: 2,
    });
    await store.close();
  });

  test("an unchanged upsert appends no change row", async () => {
    const store = await makeStore();
    await store.registerEpisodes([episode(1)], 1000);
    const seq = await store.latestSeq();
    await store.registerEpisodes([episode(1)], 2000);
    expect(await store.latestSeq()).toBe(seq);
    await store.close();
  });

  test("episodesByIds batches past the chunk size", async () => {
    const store = await makeStore();
    const episodes = Array.from({ length: 250 }, (_, i) => episode(i + 1));
    await store.registerEpisodes(episodes, 1000);
    const found = await store.episodesByIds(episodes.map((e) => e.id));
    expect(found.size).toBe(250);
    await store.close();
  });

  test("markRemoved is idempotent and never deletes state", async () => {
    const store = await makeStore();
    await store.registerEpisodes([episode(1)], 1000);
    await store.applyEvents([{ type: "watched", episodeId: id(1), at: 10 }], 1000);

    expect((await store.markRemoved([id(1)], 2000)).removed).toBe(1);
    // Already removed: no second change row, no error.
    expect((await store.markRemoved([id(1)], 3000)).removed).toBe(0);
    expect((await store.getState(id(1)))?.watched).toBe(true);
    await store.close();
  });
});

describe("state", () => {
  test("an ignored event produces no change row", async () => {
    const store = await makeStore();
    await store.applyEvents(
      [{ type: "progress", episodeId: id(1), positionMs: 500, durationMs: 1000, at: 20, deviceId: "d" }],
      1000,
    );
    const seq = await store.latestSeq();
    // Older than what is stored.
    const result = await store.applyEvents(
      [{ type: "progress", episodeId: id(1), positionMs: 100, durationMs: 1000, at: 10, deviceId: "d" }],
      2000,
    );
    expect(result.ignored).toBe(1);
    expect(result.applied).toBe(0);
    expect(await store.latestSeq()).toBe(seq);
    await store.close();
  });

  test("an empty batch touches nothing", async () => {
    const store = await makeStore();
    expect(await store.applyEvents([], 1000)).toEqual({ applied: 0, ignored: 0, touched: [] });
    expect(await store.latestSeq()).toBe(0);
    await store.close();
  });

  test("statesByIds batches past the chunk size", async () => {
    const store = await makeStore();
    const ids = Array.from({ length: 250 }, (_, i) => id(i + 1));
    await store.applyEvents(
      ids.map((episodeId) => ({ type: "watched" as const, episodeId, at: 10 })),
      1000,
    );
    expect((await store.statesByIds(ids)).size).toBe(250);
    await store.close();
  });
});

describe("devices", () => {
  test("a device id cannot be taken twice", async () => {
    const store = await makeStore();
    await store.createDevice({ id: "a-device", name: "", role: "device", tokenHash: "x", now: 1 });
    await expect(
      store.createDevice({ id: "a-device", name: "", role: "device", tokenHash: "y", now: 2 }),
    ).rejects.toThrow(DeviceIdTakenError);
    await store.close();
  });

  test("revoking is one row, and is not repeatable", async () => {
    const store = await makeStore();
    await store.createDevice({ id: "one", name: "", role: "device", tokenHash: "x", now: 1 });
    await store.createDevice({ id: "two", name: "", role: "device", tokenHash: "y", now: 2 });

    expect(await store.revokeDevice("one", 10)).toBe(true);
    expect(await store.revokeDevice("one", 11)).toBe(false);
    expect((await store.findDevice("two"))?.revokedAt).toBeNull();
    await store.close();
  });
});

describe("rate limiting", () => {
  test("counts within a window and resets in the next", async () => {
    const store = await makeStore();
    const base = 60_000;
    for (let i = 1; i <= 3; i++) {
      const hit = await store.hitRateLimit("d", 3, base + i, 60_000);
      expect(hit.allowed).toBe(true);
      expect(hit.count).toBe(i);
    }
    expect((await store.hitRateLimit("d", 3, base + 10, 60_000)).allowed).toBe(false);
    // Next window.
    expect((await store.hitRateLimit("d", 3, base + 60_001, 60_000)).allowed).toBe(true);
    await store.close();
  });

  test("buckets are per key", async () => {
    const store = await makeStore();
    await store.hitRateLimit("a", 1, 1000, 60_000);
    expect((await store.hitRateLimit("a", 1, 1001, 60_000)).allowed).toBe(false);
    expect((await store.hitRateLimit("b", 1, 1002, 60_000)).allowed).toBe(true);
    await store.close();
  });
});
