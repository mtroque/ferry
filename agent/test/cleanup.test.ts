/**
 * `cleanup` against the real server, not a mock: the agent talks to a live Hono app
 * over an in-process fetch, so the contract between the two is actually exercised.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createApp } from "../../server/src/app.ts";
import { mintCredential } from "../../server/src/auth.ts";
import type { ServerConfig } from "../../server/src/config.ts";
import { openSqlite } from "../../server/src/storage/sqlite.ts";
import { FerryStore } from "../../server/src/storage/store.ts";
import { RATE_LIMIT_PER_MINUTE, type SyncEvent } from "@ferry/shared";
import { cleanup, decideSeason, groupSeasons } from "../src/cleanup.ts";
import { Logger } from "../src/log.ts";
import { scan } from "../src/scan.ts";
import { FerryServerClient } from "../src/server-client.ts";
import { exists, listDirs, makeTestEnv, makeVideo, snapshotTree, type TestEnv } from "./helpers.ts";

let env: TestEnv;
let store: FerryStore;
let app: ReturnType<typeof createApp>;
let client: FerryServerClient;
let agentToken: string;
const log = () => new Logger(null, false);

const SERVER_CONFIG: ServerConfig = {
  storage: { kind: "sqlite", path: ":memory:" },
  rateLimitPerMinute: RATE_LIMIT_PER_MINUTE,
  host: "127.0.0.1",
  port: 0,
};

async function makeServer(): Promise<FerryServerClient> {
  store = new FerryStore(openSqlite({ path: ":memory:" }));
  await store.migrate();

  const credential = mintCredential("pc-agent");
  await store.createDevice({
    id: "pc-agent",
    name: "test agent",
    role: "agent",
    tokenHash: credential.tokenHash,
    now: Date.now(),
  });
  agentToken = credential.token;

  app = createApp(store, SERVER_CONFIG, { log: () => {} });
  return new FerryServerClient({
    baseUrl: "http://ferry.test",
    token: agentToken,
    deviceId: "pc-agent",
    fetchImpl: (url, init) => app.fetch(new Request(url, init)),
  });
}

async function pushEvents(events: SyncEvent[]): Promise<void> {
  const res = await app.fetch(
    new Request("http://ferry.test/sync", {
      method: "POST",
      headers: { authorization: `Bearer ${agentToken}`, "content-type": "application/json" },
      body: JSON.stringify({ deviceId: "pc-agent", cursor: "0", events }),
    }),
  );
  if (!res.ok) throw new Error(`sync failed: ${res.status} ${await res.text()}`);
}

/** Two seasons of two episodes each, scanned and registered. */
async function seedLibrary(): Promise<void> {
  for (const season of [1, 2]) {
    for (const episode of [1, 2]) {
      await makeVideo(
        join(
          env.library,
          "One Pace",
          `Season 0${season}`,
          `One Pace - S0${season}E0${episode} - Arc ${season} 0${episode}.mkv`,
        ),
        1,
      );
    }
  }
}

beforeEach(async () => {
  env = await makeTestEnv();
  client = await makeServer();
});
afterEach(async () => {
  await store.close();
  await env.cleanup();
});

/** Register whatever is on disk, then return the episode IDs by season. */
async function registerAll(): Promise<Map<number, string[]>> {
  const result = await scan(env.config, log(), { register: false });
  await client.registerEpisodes(
    result.index.entries.map((e) => ({
      id: e.episodeId,
      show: e.show,
      season: e.season,
      episode: e.episode,
      title: e.title,
      sizeBytes: e.sizeBytes,
      durationMs: e.durationMs,
      relPath: e.relPath,
      artwork: e.artwork,
      availableOnPc: true,
    })),
  );
  const bySeason = new Map<number, string[]>();
  for (const entry of result.index.entries) {
    bySeason.set(entry.season, [...(bySeason.get(entry.season) ?? []), entry.episodeId]);
  }
  return bySeason;
}

describe("cleanup refuses to delete what I have not watched", () => {
  test("a partially watched season is kept", async () => {
    await seedLibrary();
    const bySeason = await registerAll();
    const before = await snapshotTree(env.library);

    // Only one of season 1's two episodes is watched.
    await pushEvents([{ type: "watched", episodeId: bySeason.get(1)![0]!, at: 1000 }]);

    const report = await cleanup({ config: env.config, log: log(), client });
    expect(report.deletedSeasons).toEqual([]);
    const kept = report.decisions.find((d) => d.group.season === 1)!;
    expect(kept.deletable).toBe(false);
    expect(kept.unwatched).toBe(1);
    expect(kept.reason).toContain("1 of 2");
    expect(await snapshotTree(env.library)).toEqual(before);
  }, 60_000);

  test("an entirely unwatched season is kept", async () => {
    await seedLibrary();
    await registerAll();
    const before = await snapshotTree(env.library);
    const report = await cleanup({ config: env.config, log: log(), client });
    expect(report.deletedSeasons).toEqual([]);
    expect(report.decisions.every((d) => !d.deletable)).toBe(true);
    expect(await snapshotTree(env.library)).toEqual(before);
  }, 60_000);

  test("an episode on disk that the server has never seen blocks its season", async () => {
    await seedLibrary();
    const bySeason = await registerAll();
    for (const id of bySeason.get(1)!) await pushEvents([{ type: "watched", episodeId: id, at: 1000 }]);

    // A new file appears that nothing has registered yet.
    await makeVideo(join(env.library, "One Pace", "Season 01", "One Pace - S01E03 - Arc 1 03.mkv"), 1);
    const before = await snapshotTree(env.library);

    const report = await cleanup({ config: env.config, log: log(), client });
    expect(report.deletedSeasons).toEqual([]);
    const decision = report.decisions.find((d) => d.group.season === 1)!;
    expect(decision.unregistered).toBe(1);
    expect(decision.reason).toContain("not in the server catalog");
    expect(await snapshotTree(env.library)).toEqual(before);
  }, 60_000);

  test("an unreachable server deletes nothing", async () => {
    await seedLibrary();
    await registerAll();
    const before = await snapshotTree(env.library);

    const dead = new FerryServerClient({
      baseUrl: "http://ferry.test",
      token: agentToken,
      deviceId: "pc-agent",
      fetchImpl: () => {
        throw new Error("ECONNREFUSED");
      },
    });
    await expect(cleanup({ config: env.config, log: log(), client: dead })).rejects.toThrow(/ECONNREFUSED/);
    expect(await snapshotTree(env.library)).toEqual(before);
  }, 60_000);
});

describe("cleanup deletes a fully watched season", () => {
  test("the folder goes, the state stays, and the catalog is updated", async () => {
    await seedLibrary();
    const bySeason = await registerAll();
    const season1 = bySeason.get(1)!;
    for (const id of season1) await pushEvents([{ type: "watched", episodeId: id, at: 1000 }]);

    const report = await cleanup({ config: env.config, log: log(), client });

    expect(report.deletedSeasons).toHaveLength(1);
    expect(report.deletedSeasons[0]!.season).toBe(1);
    expect(report.markedRemoved).toBe(season1.length);
    expect(await exists(join(env.library, "One Pace", "Season 01"))).toBe(false);

    // Season 2 is untouched and was not renumbered.
    expect(await exists(join(env.library, "One Pace", "Season 02"))).toBe(true);
    expect(await listDirs(env.library)).toEqual(["One Pace", "One Pace/Season 02"]);

    // Watched state survives the bytes — that is the whole rolling-window premise.
    for (const id of season1) {
      expect((await store.getState(id))!.watched).toBe(true);
      const row = (await store.getEpisode(id))!;
      expect(row.availableOnPc).toBe(false);
      expect(row.removedAt).not.toBeNull();
    }
  }, 60_000);

  test("progress past 90% counts as watched, so a finished season is deletable", async () => {
    await seedLibrary();
    const bySeason = await registerAll();
    for (const id of bySeason.get(2)!) {
      await pushEvents([
        { type: "progress", episodeId: id, positionMs: 980, durationMs: 1000, at: 2000, deviceId: "pixel-8" },
      ]);
    }
    const report = await cleanup({ config: env.config, log: log(), client });
    expect(report.deletedSeasons.map((s) => s.season)).toEqual([2]);
  }, 60_000);

  test("an explicit unwatched protects a season again", async () => {
    await seedLibrary();
    const bySeason = await registerAll();
    const season1 = bySeason.get(1)!;
    for (const id of season1) await pushEvents([{ type: "watched", episodeId: id, at: 1000 }]);
    await pushEvents([{ type: "unwatched", episodeId: season1[0]!, at: 2000 }]);

    const report = await cleanup({ config: env.config, log: log(), client });
    expect(report.deletedSeasons).toEqual([]);
  }, 60_000);

  test("--dry-run reports the same decision and changes nothing", async () => {
    await seedLibrary();
    const bySeason = await registerAll();
    for (const id of bySeason.get(1)!) await pushEvents([{ type: "watched", episodeId: id, at: 1000 }]);
    const before = await snapshotTree(env.library);

    const report = await cleanup({ config: env.config, log: log(), client, dryRun: true });
    expect(report.deletedSeasons.map((s) => s.season)).toEqual([1]);
    expect(report.markedRemoved).toBe(0);
    expect(await snapshotTree(env.library)).toEqual(before);
    expect((await store.getEpisode(bySeason.get(1)![0]!))!.availableOnPc).toBe(true);
  }, 60_000);

  test("stray videos in a show root are reported, never deleted", async () => {
    await seedLibrary();
    const bySeason = await registerAll();
    for (const id of bySeason.get(1)!) await pushEvents([{ type: "watched", episodeId: id, at: 1000 }]);
    const stray = join(env.library, "One Pace", "loose episode nobody filed.mkv");
    await makeVideo(stray, 1);

    const report = await cleanup({ config: env.config, log: log(), client });
    expect(report.strayFiles).toHaveLength(1);
    expect(report.strayFiles[0]).toContain("loose episode nobody filed.mkv");
    expect(await exists(stray)).toBe(true);
  }, 60_000);

  test("--show limits the blast radius to one show", async () => {
    await seedLibrary();
    await makeVideo(join(env.library, "Other Show", "Season 01", "Other Show - S01E01 - Pilot.mkv"), 1);
    const bySeason = await registerAll();
    for (const [, ids] of bySeason) {
      for (const id of ids) await pushEvents([{ type: "watched", episodeId: id, at: 1000 }]);
    }

    const report = await cleanup({ config: env.config, log: log(), client, show: "Other Show" });
    expect(report.deletedSeasons).toHaveLength(1);
    expect(report.deletedSeasons[0]!.show).toBe("Other Show");
    expect(await exists(join(env.library, "One Pace", "Season 01"))).toBe(true);
  }, 60_000);
});

describe("the decision function on its own", () => {
  const entry = (episodeId: string, season = 1) => ({
    episodeId,
    path: `/lib/Show/Season 0${season}/x.mkv`,
    relPath: `Show/Season 0${season}/x.mkv`,
    libraryRoot: "/lib",
    show: "Show",
    season,
    episode: 1,
    title: "x",
    sizeBytes: 1,
    durationMs: 1,
    artwork: {},
  });

  const state = (episodeId: string, watched: boolean) => ({
    episodeId,
    positionMs: 0,
    durationMs: 0,
    at: 0,
    watched,
    watchedAt: watched ? 1 : null,
  });

  test("groups by show and season", () => {
    const groups = groupSeasons([entry("a", 1), entry("b", 1), entry("c", 2)]);
    expect(groups.map((g) => g.season)).toEqual([1, 2]);
    expect(groups[0]!.entries).toHaveLength(2);
  });

  test("all watched is deletable; one unwatched is not", () => {
    const group = groupSeasons([entry("a"), entry("b")])[0]!;
    const catalog = new Set(["a", "b"]);

    const allWatched = new Map([["a", state("a", true)], ["b", state("b", true)]]);
    expect(decideSeason(group, allWatched, catalog).deletable).toBe(true);

    const oneUnwatched = new Map([["a", state("a", true)], ["b", state("b", false)]]);
    expect(decideSeason(group, oneUnwatched, catalog).deletable).toBe(false);

    // No state at all means not watched, not "assume watched".
    expect(decideSeason(group, new Map(), catalog).deletable).toBe(false);
  });
});
