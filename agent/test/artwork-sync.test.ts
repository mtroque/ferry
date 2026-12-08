/**
 * Artwork sync, agent side, against the real server over an in-process fetch.
 *
 * This runs ImageMagick for real, because the thing most worth checking is that the
 * derivative actually lands inside the budget - a size assertion against a mocked
 * encoder would assert nothing. The source is deliberately plasma noise rather than
 * flat colour, so JPEG cannot cheat its way under the budget.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ARTWORK_BUDGETS, ARTWORK_MAX_BYTES } from "@ferry/shared";
import { createApp } from "../../server/src/app.js";
import { mintCredential } from "../../server/src/auth.js";
import type { ServerConfig } from "../../server/src/config.js";
import { openSqlite } from "../../server/src/storage/sqlite.js";
import { FerryStore } from "../../server/src/storage/store.js";
import { RATE_LIMIT_PER_MINUTE } from "@ferry/shared";
import { deriveArgs, seasonKey, sha256Hex, syncArtwork } from "../src/artwork-sync.js";
import { run } from "../src/ffprobe.js";
import type { LibraryEntry } from "../src/library.js";
import { Logger } from "../src/log.js";
import { FerryServerClient } from "../src/server-client.js";
import { makeTestEnv, type TestEnv } from "./helpers.js";

const SERVER_CONFIG: ServerConfig = {
  storage: { kind: "sqlite", path: ":memory:" },
  rateLimitPerMinute: RATE_LIMIT_PER_MINUTE,
  host: "127.0.0.1",
  port: 0,
};

let env: TestEnv;
let store: FerryStore;
let app: ReturnType<typeof createApp>;
let client: FerryServerClient;
const log = () => new Logger(null, false);

beforeEach(async () => {
  env = await makeTestEnv();
  store = new FerryStore(openSqlite({ path: ":memory:" }));
  await store.migrate();

  const credential = mintCredential("pc-agent");
  await store.createDevice({
    id: "pc-agent",
    name: "test",
    role: "agent",
    tokenHash: credential.tokenHash,
    now: Date.now(),
  });
  app = createApp(store, SERVER_CONFIG, { log: () => {} });
  client = new FerryServerClient({
    baseUrl: "http://ferry.test",
    token: credential.token,
    deviceId: "pc-agent",
    fetchImpl: (url, init) => app.fetch(new Request(url, init)),
  });
});

afterEach(async () => {
  await store.close();
  await env.cleanup();
});

/**
 * A full-size library poster, the way `maintain` would have left it: 1000x1500 of
 * plasma noise, which is far too big for the budget and does not compress away.
 */
async function makePoster(path: string, size = "1000x1500"): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  const result = await run([
    "magick",
    "-size",
    size,
    "plasma:fractal",
    "-quality",
    "98",
    path,
  ]);
  if (result.code !== 0) throw new Error(`could not make a test poster: ${result.stderr}`);
}

function entry(over: Partial<LibraryEntry> = {}): LibraryEntry {
  return {
    episodeId: "a".repeat(64),
    path: join(env.library, "One Piece/Season 01/ep.mkv"),
    relPath: "One Piece/Season 01/ep.mkv",
    libraryRoot: env.library,
    show: "One Piece",
    season: 1,
    episode: 1,
    title: "Episode 1",
    sizeBytes: 1000,
    durationMs: 1000,
    artwork: { poster: "One Piece/Season 01/poster.jpg" },
    ...over,
  };
}

describe("deriveArgs", () => {
  test("resizes and centre-crops to the budget box, and strips metadata", () => {
    const args = deriveArgs("magick", "in.jpg", "out.jpg", "poster", 82);
    const budget = ARTWORK_BUDGETS.poster;
    expect(args).toContain("-strip");
    expect(args).toContain(`${budget.width}x${budget.height}^`);
    expect(args).toContain(`${budget.width}x${budget.height}`);
    expect(args[args.indexOf("-quality") + 1]).toBe("82");
    expect(args.at(-1)).toBe("out.jpg");
  });
});

describe("syncArtwork", () => {
  test("derives a poster inside its budget and uploads it", async () => {
    const source = join(env.library, "One Piece/Season 01/poster.jpg");
    await makePoster(source);
    const before = (await stat(source)).size;

    const result = await syncArtwork(env.config, log(), [entry()], client);

    expect(result.prepared).toBe(1);
    expect(result.uploaded).toBe(1);
    // The whole point: what goes up is a small fraction of what is on disk.
    expect(result.uploadedBytes).toBeLessThanOrEqual(ARTWORK_BUDGETS.poster.targetBytes);
    expect(result.uploadedBytes).toBeLessThan(before);

    const refs = result.refs.get(seasonKey(entry()));
    expect(refs?.poster).toMatch(/^[0-9a-f]{64}$/);

    // ...and the server has the exact bytes under that hash.
    const stored = await store.getArtwork(refs!.poster!);
    expect(stored).not.toBeNull();
    expect(sha256Hex(stored!.bytes)).toBe(refs!.poster!);
    expect(stored!.bytes.byteLength).toBeLessThanOrEqual(ARTWORK_MAX_BYTES);
  }, 60_000);

  test("the derivative is exactly the budget's dimensions", async () => {
    const source = join(env.library, "One Piece/Season 01/poster.jpg");
    // A 4:3 source, so the centre-crop has real work to do.
    await makePoster(source, "1200x900");
    const result = await syncArtwork(env.config, log(), [entry()], client);

    const id = result.refs.get(seasonKey(entry()))!.poster!;
    const bytes = (await store.getArtwork(id))!.bytes;
    const out = join(env.state, "probe.jpg");
    await writeFile(out, bytes);

    const probed = await run(["magick", "identify", "-format", "%wx%h", out]);
    expect(probed.stdout.trim()).toBe(
      `${ARTWORK_BUDGETS.poster.width}x${ARTWORK_BUDGETS.poster.height}`,
    );
  }, 60_000);

  test("a season poster shared by 24 episodes is uploaded once", async () => {
    const source = join(env.library, "One Piece/Season 01/poster.jpg");
    await makePoster(source);

    const entries = Array.from({ length: 24 }, (_, i) =>
      entry({ episodeId: String(i).padStart(2, "0").repeat(32), episode: i + 1 }),
    );
    const result = await syncArtwork(env.config, log(), entries, client);

    expect(result.prepared).toBe(1);
    expect(result.uploaded).toBe(1);
    expect((await store.artworkStats()).count).toBe(1);
    // Every episode still gets the reference.
    expect(result.refs.size).toBe(1);
  }, 60_000);

  test("a second run with nothing changed uploads nothing and re-encodes nothing", async () => {
    const source = join(env.library, "One Piece/Season 01/poster.jpg");
    await makePoster(source);

    const first = await syncArtwork(env.config, log(), [entry()], client);
    expect(first.uploaded).toBe(1);

    const second = await syncArtwork(env.config, log(), [entry()], client);
    expect(second.prepared).toBe(0);
    expect(second.uploaded).toBe(0);
    // Still resolves to the same hash, from the cache.
    expect(second.refs.get(seasonKey(entry()))?.poster).toBe(
      first.refs.get(seasonKey(entry()))?.poster,
    );
  }, 60_000);

  test("re-rendered artwork is re-derived and re-uploaded under a new hash", async () => {
    const source = join(env.library, "One Piece/Season 01/poster.jpg");
    await makePoster(source);
    const first = await syncArtwork(env.config, log(), [entry()], client);

    // `maintain` rendered a different poster for the season.
    await makePoster(source, "1000x1500");
    const later = new Date(Date.now() + 10_000);
    await utimes(source, later, later);

    const second = await syncArtwork(env.config, log(), [entry()], client);
    expect(second.prepared).toBe(1);
    expect(second.refs.get(seasonKey(entry()))?.poster).not.toBe(
      first.refs.get(seasonKey(entry()))?.poster,
    );
    expect((await store.artworkStats()).count).toBe(2);
  }, 60_000);

  test("missing artwork on disk is skipped, not fatal", async () => {
    // The entry claims a poster that was never rendered.
    const result = await syncArtwork(env.config, log(), [entry()], client);
    expect(result.skipped).toBe(1);
    expect(result.uploaded).toBe(0);
    expect(result.refs.size).toBe(0);
  }, 30_000);

  test("an entry with no artwork reference does nothing at all", async () => {
    const result = await syncArtwork(env.config, log(), [entry({ artwork: {} })], client);
    expect(result).toMatchObject({ prepared: 0, uploaded: 0, skipped: 0 });
    expect(result.refs.size).toBe(0);
  }, 30_000);

  test("without a client it prepares derivatives and touches no network", async () => {
    const source = join(env.library, "One Piece/Season 01/poster.jpg");
    await makePoster(source);

    const result = await syncArtwork(env.config, log(), [entry()], null);
    expect(result.prepared).toBe(1);
    expect(result.uploaded).toBe(0);
    expect(result.refs.get(seasonKey(entry()))?.poster).toMatch(/^[0-9a-f]{64}$/);
    // Nothing reached the server.
    expect((await store.artworkStats()).count).toBe(0);
  }, 60_000);

  test("a failed upload is a warning, not a failed scan", async () => {
    const source = join(env.library, "One Piece/Season 01/poster.jpg");
    await makePoster(source);

    // Negotiation succeeds, the PUT does not - the realistic failure, since the agent
    // is talking to the public internet and the upload is the long request.
    const flaky = {
      ...client,
      artworkMissing: (ids: string[]) => Promise.resolve(ids),
      putArtwork: () => Promise.reject(new Error("ECONNRESET")),
    } as unknown as FerryServerClient;

    const result = await syncArtwork(env.config, log(), [entry()], flaky);

    expect(result.prepared).toBe(1);
    expect(result.uploaded).toBe(0);
    expect(result.skipped).toBe(1);
    // The refs are still filled in, so the catalog push can proceed and a later run
    // retries the upload.
    expect(result.refs.get(seasonKey(entry()))?.poster).toMatch(/^[0-9a-f]{64}$/);
  }, 60_000);

  test("the bytes are cached locally, so a later run can upload without re-encoding", async () => {
    const source = join(env.library, "One Piece/Season 01/poster.jpg");
    await makePoster(source);

    // First run derives but fails to upload.
    const first = await syncArtwork(env.config, log(), [entry()], {
      ...client,
      artworkMissing: (ids: string[]) => Promise.resolve(ids),
      putArtwork: () => Promise.reject(new Error("offline")),
    } as unknown as FerryServerClient);
    const id = first.refs.get(seasonKey(entry()))!.poster!;

    // The derivative is on disk under its hash.
    const cached = await readFile(join(env.state, "artwork", `${id}.jpg`));
    expect(sha256Hex(new Uint8Array(cached))).toBe(id);

    // Second run uploads it from the cache without deriving again.
    const second = await syncArtwork(env.config, log(), [entry()], client);
    expect(second.prepared).toBe(0);
    expect(second.uploaded).toBe(1);
    expect(await store.getArtwork(id)).not.toBeNull();
  }, 60_000);
});
