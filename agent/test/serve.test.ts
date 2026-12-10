/** The file server the phone downloads from, driven through the real Hono app. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { episodeIdOfFile } from "@ferry/shared";
import { Logger } from "../src/log.js";
import { scan } from "../src/scan.js";
import { ServeIndex, createServeApp } from "../src/serve.js";
import { makeTestEnv, makeVideo, type TestEnv } from "./helpers.js";

let env: TestEnv;
let app: ReturnType<typeof createServeApp>;
let index: ServeIndex;
let episodeId: string;
let videoPath: string;
const log = () => new Logger(null, false);

beforeEach(async () => {
  env = await makeTestEnv();
  videoPath = join(env.library, "One Pace", "Season 01", "One Pace - S01E01 - Romance Dawn 01.mkv");
  await makeVideo(videoPath, 2);
  await writeFile(join(env.library, "One Pace", "Season 01", "poster.jpg"), "not really a jpeg, but bytes");
  await scan(env.config, log(), { register: false });
  episodeId = await episodeIdOfFile(videoPath);

  index = new ServeIndex(env.config, log());
  await index.load();
  app = createServeApp(env.config, index, log());
});
afterEach(() => env.cleanup());

describe("GET /health", () => {
  test("is how the phone learns the PC is on", async () => {
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; service: string; episodes: number };
    expect(body.ok).toBe(true);
    expect(body.service).toBe("ferry-agent");
    expect(body.episodes).toBe(1);
  });
});

describe("GET /files/:episodeId", () => {
  test("serves the whole file with a strong validator", async () => {
    const res = await app.request(`/files/${episodeId}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(res.headers.get("etag")).toBe(`"${episodeId}"`);
    expect(res.headers.get("content-type")).toBe("video/x-matroska");

    const served = Buffer.from(await res.arrayBuffer());
    expect(served.equals(await readFile(videoPath))).toBe(true);
    expect(res.headers.get("content-length")).toBe(String(served.length));
  });

  test("serves a byte range as 206 with the right slice", async () => {
    const whole = await readFile(videoPath);
    const res = await app.request(`/files/${episodeId}`, { headers: { range: "bytes=100-199" } });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe(`bytes 100-199/${whole.length}`);
    expect(res.headers.get("content-length")).toBe("100");
    const slice = Buffer.from(await res.arrayBuffer());
    expect(slice.equals(whole.subarray(100, 200))).toBe(true);
  });

  test("a resumed download gets the tail of the file", async () => {
    const whole = await readFile(videoPath);
    const from = whole.length - 50;
    const res = await app.request(`/files/${episodeId}`, { headers: { range: `bytes=${from}-` } });
    expect(res.status).toBe(206);
    const tail = Buffer.from(await res.arrayBuffer());
    expect(tail.equals(whole.subarray(from))).toBe(true);
  });

  test("reassembling two ranges reproduces the file byte for byte", async () => {
    const whole = await readFile(videoPath);
    const mid = Math.floor(whole.length / 2);
    const first = Buffer.from(
      await (await app.request(`/files/${episodeId}`, { headers: { range: `bytes=0-${mid - 1}` } })).arrayBuffer(),
    );
    const second = Buffer.from(
      await (await app.request(`/files/${episodeId}`, { headers: { range: `bytes=${mid}-` } })).arrayBuffer(),
    );
    expect(Buffer.concat([first, second]).equals(whole)).toBe(true);
  });

  test("a range past the end is 416, not a silent restart", async () => {
    const res = await app.request(`/files/${episodeId}`, { headers: { range: "bytes=999999999-" } });
    expect(res.status).toBe(416);
    expect(res.headers.get("content-range")).toMatch(/^bytes \*\/\d+$/);
  });

  test("an unknown or malformed id is 404 / 400", async () => {
    expect((await app.request(`/files/${"a".repeat(64)}`)).status).toBe(404);
    expect((await app.request("/files/not-an-id")).status).toBe(400);
  });

  test("a file the index knows but cleanup has deleted is 410, so the phone re-syncs", async () => {
    await rm(videoPath);
    const res = await app.request(`/files/${episodeId}`);
    expect(res.status).toBe(410);
  });

  test("the ID still resolves after the file is renamed and re-scanned", async () => {
    const renamed = join(env.library, "One Pace", "Season 01", "One Pace - S01E01 - Renamed Title.mkv");
    await rename(videoPath, renamed);
    await scan(env.config, log(), { register: false });
    await index.refresh();

    const res = await app.request(`/files/${episodeId}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-ferry-episode-id")).toBe(episodeId);
  });

  test("auto-reloads index.json from disk after a separate scan renames a file", async () => {
    const renamed = join(env.library, "One Pace", "Season 01", "One Pace - S01E01 - Updated Title.mkv");
    await rename(videoPath, renamed);
    // Ensure index.json gets a distinct timestamp even on fast filesystems.
    await new Promise((r) => setTimeout(r, 15));
    await scan(env.config, log(), { register: false });

    const res = await app.request(`/files/${episodeId}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-ferry-episode-id")).toBe(episodeId);
  });

  test("auto-reloads index.json from disk when a separate scan adds a new episode", async () => {
    const addedPath = join(env.library, "One Pace", "Season 01", "One Pace - S01E02 - Romance Dawn 02.mkv");
    await makeVideo(addedPath, 1);
    const addedId = await episodeIdOfFile(addedPath);
    await new Promise((r) => setTimeout(r, 15));
    await scan(env.config, log(), { register: false });

    const res = await app.request(`/files/${addedId}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-ferry-episode-id")).toBe(addedId);

    const health = (await (await app.request("/health")).json()) as { episodes: number };
    expect(health.episodes).toBe(2);
  });
});

describe("artwork is not served from the PC any more", () => {
  // Artwork moved to the server so the library is browsable with the PC off. Serving
  // it from here as well would mean two sources of truth for the same image, and the
  // one that worked would depend on whether the PC happened to be awake.
  test("the old /artwork route is gone", async () => {
    expect((await app.request(`/artwork/${episodeId}/poster`)).status).toBe(404);
    expect((await app.request(`/artwork/${episodeId}/thumb`)).status).toBe(404);
  });

  test("video is still the only thing this server streams", async () => {
    expect((await app.request(`/files/${episodeId}`)).status).toBe(200);
  });
});

describe("POST /reindex", () => {
  test("needs the agent token", async () => {
    expect((await app.request("/reindex", { method: "POST" })).status).toBe(401);
    expect(
      (await app.request("/reindex", { method: "POST", headers: { authorization: "Bearer wrong" } })).status,
    ).toBe(401);
  });

  test("picks up a new episode without a restart", async () => {
    await makeVideo(join(env.library, "One Pace", "Season 01", "One Pace - S01E02 - Romance Dawn 02.mkv"), 1);
    const res = await app.request("/reindex", {
      method: "POST",
      headers: { authorization: `Bearer ${env.config.server.token}` },
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { episodes: number }).episodes).toBe(2);
  });
});

describe("scan", () => {
  test("indexes by content and reports files it will not guess about", async () => {
    await makeVideo(join(env.library, "One Pace", "loose.mkv"), 1);
    await makeVideo(join(env.library, "One Pace", "Season 01", "no tag.mkv"), 1);

    const result = await scan(env.config, log(), { register: false });
    expect(result.index.entries).toHaveLength(1);
    expect(result.skipped).toHaveLength(2);
    expect(result.skipped.map((s) => s.reason).sort()).toEqual([
      "filename has no SxxExx tag",
      "not inside a <Show>/Season NN/ folder",
    ]);
  });

  test("the index records the title from the NFO when there is one", async () => {
    await writeFile(
      join(env.library, "One Pace", "Season 01", "One Pace - S01E01 - Romance Dawn 01.nfo"),
      "<episodedetails><title>A Title From The NFO</title></episodedetails>",
    );
    const result = await scan(env.config, log(), { register: false });
    expect(result.index.entries[0]!.title).toBe("A Title From The NFO");
  });
});
