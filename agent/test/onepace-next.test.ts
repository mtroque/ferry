import { describe, expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentConfig } from "../src/config.js";
import { Logger } from "../src/log.js";
import type { OnePaceCatalog } from "../src/maintain/onepace.js";
import { queueNextOnePaceArc, selectNextOnePaceArc } from "../src/onepace-next.js";
import { QBittorrentClient } from "../src/qbittorrent.js";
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

      // First run: Impel Down is on disk -> queues Marineford.
      const first = await queueNextOnePaceArc({
        config,
        log,
        offline: true,
        catalog: CATALOG,
        qbitClient,
      });
      expect(first.status).toBe("queued");
      expect(first.target?.arc.slug).toBe("marineford");
      expect(first.queued.map((t) => t.hash)).toEqual([H3]);
      expect(added).toHaveLength(1);

      // Second run: Marineford is now in qBittorrent -> advances to Post-War.
      const second = await queueNextOnePaceArc({
        config,
        log,
        offline: true,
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
        catalog: CATALOG,
        qbitClient,
      });
      expect(third.status).toBe("up-to-date");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
