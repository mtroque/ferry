import { describe, expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentConfig } from "../src/config.js";
import { Logger } from "../src/log.js";
import type { MaintainOptions, MaintainResult } from "../src/maintain/index.js";
import type { OnePaceCatalog } from "../src/maintain/onepace.js";
import {
  loadPendingOnePaceJobs,
  processPendingOnePaceJobs,
  queueNextOnePaceArc,
  selectNextOnePaceArc,
} from "../src/onepace-next.js";
import { isTorrentComplete, QBittorrentClient } from "../src/qbittorrent.js";
import type { FetchLike } from "../src/server-client.js";

const H1 = "1111111111111111111111111111111111111111";
const H2 = "2222222222222222222222222222222222222222";
const H3 = "3333333333333333333333333333333333333333";
const H4 = "4444444444444444444444444444444444444444";
const H_SPEC = "5555555555555555555555555555555555555555";

function dl(hash: string, name: string) {
  return {
    id: hash,
    resolution: 720,
    cut: null,
    magnetHref: `magnet:?xt=urn:btih:${hash}&dn=${encodeURIComponent(name)}`,
    torrentHref: `/torrents/${hash}.torrent`,
    nyaaHref: null,
    batchHref: null,
    sizeLabel: "1.5 GiB",
    partTitle: null,
    scope: { complete: true, count: 5, range: "" },
    supersededCount: 0,
    supersededRange: "",
  };
}

const CATALOG: OnePaceCatalog = {
  sourceUrl: "https://onepace.net/en/watch",
  arcs: [
    {
      slug: "amazon-lily",
      title: "Amazon Lily",
      special: false,
      downloads: [dl(H1, "Amazon Lily")],
      episodes: [{ part: 1, title: "Amazon Lily 01" }],
    },
    {
      slug: "impel-down",
      title: "Impel Down",
      special: false,
      downloads: [dl(H2, "Impel Down")],
      episodes: [{ part: 1, title: "Impel Down 01" }],
    },
    {
      slug: "marineford",
      title: "Marineford",
      special: false,
      downloads: [dl(H3, "Marineford")],
      episodes: [{ part: 1, title: "Marineford 01" }],
    },
    {
      slug: "post-war",
      title: "Post-War",
      special: false,
      episodes: [
        {
          part: 1,
          title: "Post-War 01",
          downloads: [{ ...dl(H4, "Post-War 01"), scope: null }],
        },
      ],
    },
    {
      slug: "warship-island",
      title: "Warship Island",
      special: true,
      downloads: [dl(H_SPEC, "Warship Island")],
      episodes: [{ part: 1, title: "Warship Island 01" }],
    },
  ],
};

function makeConfig(root: string): AgentConfig {
  return {
    libraryRoots: [join(root, "library")],
    downloadsRoot: join(root, "downloads"),
    stateDir: join(root, "state"),
    server: { url: "https://example.invalid", token: "pc-agent.secret", protectionBypass: "" },
    tmdbApiKey: "",
    claudePath: "claude",
    ffprobePath: "ffprobe",
    ffmpegPath: "ffmpeg",
    magickPath: "magick",
    fontPath: "",
    serve: { host: "127.0.0.1", port: 8788 },
    keepRuns: 5,
    deviceId: "pc-agent",
    daemon: { rescanMinutes: 0 },
    qbittorrent: {
      url: "http://127.0.0.1:8080",
      username: "",
      password: "",
      category: "one-pace",
      savePath: "",
    },
  };
}

describe("QBittorrentClient", () => {
  test("authenticates with SID cookie, lists torrents, and adds magnet links", async () => {
    const calls: { url: string; method: string; cookie: string | null; body: string | null }[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url,
        method: init?.method ?? "GET",
        cookie: headers.get("cookie"),
        body: typeof init?.body === "string" ? init.body : null,
      });
      if (url.endsWith("/api/v2/auth/login")) {
        return new Response("Ok.", { status: 200, headers: { "set-cookie": "SID=abc123; Path=/" } });
      }
      if (url.endsWith("/api/v2/torrents/info")) {
        return new Response(
          JSON.stringify([{ hash: H1.toUpperCase(), name: "Amazon Lily", state: "uploading", category: "one-pace", save_path: "/srv/downloads" }]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/api/v2/torrents/add")) {
        return new Response("Ok.", { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const client = new QBittorrentClient({
      url: "http://127.0.0.1:8080",
      username: "admin",
      password: "pw",
      fetchImpl,
    });

    const torrents = await client.listTorrents();
    expect(torrents).toHaveLength(1);
    expect(torrents[0]!.hash).toBe(H1);

    await client.addTorrents({
      urls: [`magnet:?xt=urn:btih:${H2}`],
      category: "one-pace",
      savePath: "/srv/downloads",
    });

    expect(calls.map((c) => c.url)).toEqual([
      "http://127.0.0.1:8080/api/v2/auth/login",
      "http://127.0.0.1:8080/api/v2/torrents/info",
      "http://127.0.0.1:8080/api/v2/torrents/add",
    ]);
    expect(calls[1]!.cookie).toBe("SID=abc123");
    expect(calls[2]!.cookie).toBe("SID=abc123");
    expect(calls[2]!.body).toContain("category=one-pace");
    expect(calls[2]!.body).toContain("savepath=%2Fsrv%2Fdownloads");
  });

  test("surfaces a helpful error on 403 Forbidden", async () => {
    const client = new QBittorrentClient({
      url: "http://127.0.0.1:8080",
      fetchImpl: async () => new Response("Forbidden", { status: 403 }),
    });
    await expect(client.listTorrents()).rejects.toThrow(/403 Forbidden/);
  });
});

describe("onepace next", () => {
  test("selectNextOnePaceArc advances past highest detected arc and ignores specials by default", () => {
    const sel = selectNextOnePaceArc(CATALOG, [
      { index: 1, arc: CATALOG.arcs[1]!, source: "disk" },
    ]);
    expect(sel.target?.arc.slug).toBe("marineford");
    expect(sel.target?.seasonNumber).toBe(3);

    // At the last mainline arc (Post-War), returns null instead of queueing a special.
    const atEnd = selectNextOnePaceArc(CATALOG, [
      { index: 3, arc: CATALOG.arcs[3]!, source: "qbittorrent" },
    ]);
    expect(atEnd.target).toBeNull();

    // Explicit --arc can still select a special.
    const explicit = selectNextOnePaceArc(CATALOG, [], "Warship Island");
    expect(explicit.target?.arc.slug).toBe("warship-island");
    expect(explicit.target?.seasonNumber).toBeNull();
  });

  test("queues the arc after the latest season on disk and skips already-queued arcs", async () => {
    const root = join(tmpdir(), `ferry-onepace-next-${Date.now()}`);
    await mkdir(join(root, "library", "One Pace", "Season 24 - Impel Down"), { recursive: true });
    await mkdir(join(root, "state"), { recursive: true });
    const log = new Logger(join(root, "state", "test.log"), false);

    try {
      const added: string[] = [];
      const qbitTorrents: { hash: string; name: string; state: string; category: string; save_path: string }[] = [];
      const qbitClient = new QBittorrentClient({
        url: "http://127.0.0.1:8080",
        fetchImpl: async (url, init) => {
          if (url.endsWith("/api/v2/torrents/info")) {
            return new Response(JSON.stringify(qbitTorrents), { status: 200 });
          }
          if (url.endsWith("/api/v2/torrents/add")) {
            const params = new URLSearchParams(String(init?.body ?? ""));
            const urls = (params.get("urls") ?? "").split("\n").filter(Boolean);
            added.push(...urls);
            for (const u of urls) {
              const m = /btih:([a-f0-9]{40})/i.exec(u);
              if (m) qbitTorrents.push({ hash: m[1]!, name: "queued", state: "downloading", category: "one-pace", save_path: "" });
            }
            return new Response("Ok.", { status: 200 });
          }
          return new Response("not found", { status: 404 });
        },
      });

      const config = makeConfig(root);

      // First run (--no-maintain): Impel Down is on disk -> queues Marineford.
      const first = await queueNextOnePaceArc({
        config,
        log,
        offline: true,
        autoMaintain: false,
        catalog: CATALOG,
        qbitClient,
      });
      expect(first.status).toBe("queued");
      expect(first.target?.arc.slug).toBe("marineford");
      expect(first.queued.map((t) => t.hash)).toEqual([H3]);
      expect(first.savePath).toBe(join(root, "downloads", "one-pace", "marineford"));
      expect(added).toHaveLength(1);

      // Second run (--no-maintain): Marineford is now in qBittorrent -> advances to Post-War.
      const second = await queueNextOnePaceArc({
        config,
        log,
        offline: true,
        autoMaintain: false,
        catalog: CATALOG,
        qbitClient,
      });
      expect(second.status).toBe("queued");
      expect(second.target?.arc.slug).toBe("post-war");
      expect(second.queued.map((t) => t.hash)).toEqual([H4]);

      // Third run: Post-War is the last mainline arc -> up-to-date.
      const third = await queueNextOnePaceArc({
        config,
        log,
        offline: true,
        autoMaintain: false,
        catalog: CATALOG,
        qbitClient,
      });
      expect(third.status).toBe("up-to-date");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("default foreground mode waits for completion, removes torrent (keeping files), and runs maintain", async () => {
    const root = join(tmpdir(), `ferry-onepace-fg-${Date.now()}`);
    await mkdir(join(root, "library", "One Pace", "Season 24 - Impel Down"), { recursive: true });
    await mkdir(join(root, "state"), { recursive: true });
    const log = new Logger(join(root, "state", "test.log"), false);

    try {
      let pollCount = 0;
      const deletedBodies: string[] = [];
      const qbitClient = new QBittorrentClient({
        url: "http://127.0.0.1:8080",
        fetchImpl: async (url, init) => {
          if (url.includes("/api/v2/torrents/info")) {
            if (!url.includes("hashes=")) {
              return new Response(JSON.stringify([]), { status: 200 });
            }
            pollCount += 1;
            const progress = pollCount >= 2 ? 1 : 0.45;
            const state = pollCount >= 2 ? "uploading" : "downloading";
            return new Response(
              JSON.stringify([{ hash: H3, name: "Marineford", state, progress, dlspeed: 1000, eta: 10, category: "one-pace", save_path: "" }]),
              { status: 200 },
            );
          }
          if (url.endsWith("/api/v2/torrents/add")) {
            return new Response("Ok.", { status: 200 });
          }
          if (url.endsWith("/api/v2/torrents/delete")) {
            deletedBodies.push(String(init?.body ?? ""));
            return new Response("", { status: 200 });
          }
          return new Response("not found", { status: 404 });
        },
      });

      const maintainCalls: MaintainOptions[] = [];
      const maintainFn = async (opts: MaintainOptions): Promise<MaintainResult> => {
        maintainCalls.push(opts);
        return {
          status: "completed",
          runId: "20261211-001500",
          run: {
            runId: "20261211-001500",
            dir: join(root, "state", "runs", "20261211-001500"),
            scratch: join(root, "state", "scratch", "20261211-001500"),
            log: join(root, "state", "runs", "20261211-001500", "log.txt"),
            renames: "",
            undo: "",
            plan: "",
            inventory: "",
          },
          plan: {
            runId: "20261211-001500",
            show: "One Pace",
            mode: "local",
            episodes: [],
            seasons: [],
            skipped: [],
            warnings: [],
          },
          result: { filed: [{ episodeId: "id1", relPath: "One Pace/Season 26 - Marineford/ep01.mkv", season: 26, episode: 1, title: "Marineford 01" }], warnings: [], manifest: { runId: "20261211-001500", startedAt: 0, finishedAt: 1, libraryRoot: "", moves: [], created: [], createdDirs: [] } },
        };
      };

      const report = await queueNextOnePaceArc({
        config: makeConfig(root),
        log,
        offline: true,
        catalog: CATALOG,
        qbitClient,
        maintainFn,
        pollIntervalMs: 1,
        sleepFn: async () => {},
      });

      expect(report.status).toBe("maintained");
      expect(pollCount).toBe(2);
      expect(deletedBodies).toEqual([`hashes=${H3}&deleteFiles=false`]);
      expect(maintainCalls).toHaveLength(1);
      expect(maintainCalls[0]!.showName).toBe("One Pace");
      expect(maintainCalls[0]!.downloadsDir).toBe(join(root, "downloads", "one-pace", "marineford"));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("background mode persists pending job and daemon finalizes it once complete", async () => {
    const root = join(tmpdir(), `ferry-onepace-bg-${Date.now()}`);
    await mkdir(join(root, "library", "One Pace", "Season 24 - Impel Down"), { recursive: true });
    await mkdir(join(root, "state"), { recursive: true });
    const log = new Logger(join(root, "state", "test.log"), false);
    const config = makeConfig(root);

    try {
      let progress = 0.2;
      let state = "downloading";
      const deletedBodies: string[] = [];
      const qbitClient = new QBittorrentClient({
        url: "http://127.0.0.1:8080",
        fetchImpl: async (url, init) => {
          if (url.includes("/api/v2/torrents/info")) {
            if (!url.includes("hashes=")) {
              return new Response(JSON.stringify([]), { status: 200 });
            }
            return new Response(
              JSON.stringify([{ hash: H3, name: "Marineford", state, progress, dlspeed: 0, eta: 0, category: "one-pace", save_path: "" }]),
              { status: 200 },
            );
          }
          if (url.endsWith("/api/v2/torrents/add")) return new Response("Ok.", { status: 200 });
          if (url.endsWith("/api/v2/torrents/delete")) {
            deletedBodies.push(String(init?.body ?? ""));
            return new Response("", { status: 200 });
          }
          return new Response("not found", { status: 404 });
        },
      });

      const report = await queueNextOnePaceArc({
        config,
        log,
        offline: true,
        background: true,
        catalog: CATALOG,
        qbitClient,
      });

      expect(report.status).toBe("queued-background");
      expect((await loadPendingOnePaceJobs(config.stateDir)).map((j) => j.arcSlug)).toEqual(["marineford"]);

      let maintainCount = 0;
      const maintainFn = async (): Promise<MaintainResult> => {
        maintainCount += 1;
        return { status: "nothing-to-do", runId: "20261211-001501", run: { runId: "20261211-001501", dir: "", scratch: "", log: "", renames: "", undo: "", plan: "", inventory: "" } };
      };

      // Tick 1: still downloading -> remains pending.
      const tick1 = await processPendingOnePaceJobs({ config, log, qbitClient, maintainFn });
      expect(tick1.stillPending).toBe(1);
      expect(maintainCount).toBe(0);
      expect(deletedBodies).toHaveLength(0);

      // Tick 2: finished downloading -> removed from qBittorrent, maintain runs, job cleared.
      progress = 1;
      state = "stalledUP";
      const tick2 = await processPendingOnePaceJobs({ config, log, qbitClient, maintainFn });
      expect(tick2.maintained).toEqual(["marineford"]);
      expect(tick2.stillPending).toBe(0);
      expect(deletedBodies).toEqual([`hashes=${H3}&deleteFiles=false`]);
      expect(maintainCount).toBe(1);
      expect(await loadPendingOnePaceJobs(config.stateDir)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("isTorrentComplete waits for checking/moving states to finish", () => {
    const base = { hash: H1, name: "x", progress: 1, dlspeed: 0, eta: 0, category: "", savePath: "" };
    expect(isTorrentComplete({ ...base, state: "uploading" })).toBe(true);
    expect(isTorrentComplete({ ...base, state: "pausedUP" })).toBe(true);
    expect(isTorrentComplete({ ...base, state: "checkingUP" })).toBe(false);
    expect(isTorrentComplete({ ...base, state: "moving" })).toBe(false);
    expect(isTorrentComplete({ ...base, progress: 0.99, state: "downloading" })).toBe(false);
  });
});
