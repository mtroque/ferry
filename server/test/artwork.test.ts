/**
 * Artwork sync.
 *
 * The point of this feature is that the library is browsable with the PC off, so the
 * properties worth pinning are: the bytes are content-addressed and verified, the agent
 * only uploads what is missing, a season poster is stored once however many episodes
 * reference it, and a device can read it all back over the authenticated endpoint.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ARTWORK_MAX_BYTES, type SyncResponse } from "@ferry/shared";
import { sha256Hex } from "../src/auth.js";
import { episode, id, makeHarness, type Harness } from "./helpers.js";

let h: Harness;

beforeEach(async () => {
  h = await makeHarness();
});
afterEach(() => h.close());

/** Deterministic pseudo-JPEG bytes. The server never decodes them, only hashes them. */
function bytes(seed: number, length = 1024): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 2_654_435_761 + seed * 97) % 256;
  return out;
}

const put = (data: Uint8Array, artworkId?: string) =>
  h.call(`/artwork/${artworkId ?? sha256Hex(data)}`, {
    method: "PUT",
    raw: data,
    token: h.tokens["pc-agent"],
    headers: { "content-type": "image/jpeg" },
  });

describe("upload", () => {
  test("the agent uploads artwork and a device reads it back", async () => {
    const poster = bytes(1);
    const posterId = sha256Hex(poster);

    const stored = await put(poster);
    expect(stored.status).toBe(200);
    expect(stored.body.stored).toBe(true);

    const fetched = await h.call(`/artwork/${posterId}`, { token: h.tokens["ferry-phone"] });
    expect(fetched.status).toBe(200);
    const got = new Uint8Array(await fetched.res.arrayBuffer());
    expect([...got]).toEqual([...poster]);
    expect(fetched.res.headers.get("content-type")).toBe("image/jpeg");
  });

  test("the response is immutably cacheable, because a hash cannot change", async () => {
    const poster = bytes(2);
    await put(poster);
    const fetched = await h.call(`/artwork/${sha256Hex(poster)}`);
    expect(fetched.res.headers.get("cache-control")).toContain("immutable");
    expect(fetched.res.headers.get("etag")).toBe(`"${sha256Hex(poster)}"`);
  });

  test("bytes that do not hash to their id are refused", async () => {
    const res = await put(bytes(3), sha256Hex(bytes(4)));
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("artwork_hash_mismatch");
  });

  test("re-uploading the same artwork is a no-op, not a duplicate", async () => {
    const poster = bytes(5);
    expect((await put(poster)).body.stored).toBe(true);
    expect((await put(poster)).body.stored).toBe(false);
    expect((await h.store.artworkStats()).count).toBe(1);
  });

  test("artwork over the budget is refused rather than truncated", async () => {
    const huge = bytes(6, ARTWORK_MAX_BYTES + 1);
    const res = await put(huge);
    expect(res.status).toBe(413);
    expect(res.body.error).toBe("artwork_too_large");
  });

  test("an empty body is refused", async () => {
    const res = await h.call(`/artwork/${"a".repeat(64)}`, {
      method: "PUT",
      raw: new Uint8Array(0),
      token: h.tokens["pc-agent"],
    });
    expect(res.status).toBe(400);
  });

  test("a device may not upload artwork", async () => {
    const poster = bytes(7);
    const res = await h.call(`/artwork/${sha256Hex(poster)}`, {
      method: "PUT",
      raw: poster,
      token: h.tokens["ferry-phone"],
    });
    expect(res.status).toBe(403);
  });

  test("artwork reads require a credential", async () => {
    const poster = bytes(8);
    await put(poster);
    const res = await h.call(`/artwork/${sha256Hex(poster)}`, { token: null });
    expect(res.status).toBe(401);
  });

  test("a malformed artwork id is a 400 and a missing one a 404", async () => {
    expect((await h.call("/artwork/not-a-hash")).status).toBe(400);
    expect((await h.call(`/artwork/${"b".repeat(64)}`)).status).toBe(404);
  });
});

describe("missing-set negotiation", () => {
  test("the agent is told only what it still has to upload", async () => {
    const have = bytes(10);
    const need = bytes(11);
    await put(have);

    const res = await h.call("/artwork/missing", {
      body: { ids: [sha256Hex(have), sha256Hex(need)] },
      token: h.tokens["pc-agent"],
    });
    expect(res.status).toBe(200);
    expect(res.body.missing).toEqual([sha256Hex(need)]);
  });

  test("a re-run that changed nothing uploads nothing", async () => {
    const poster = bytes(12);
    await put(poster);
    const res = await h.call("/artwork/missing", {
      body: { ids: [sha256Hex(poster)] },
      token: h.tokens["pc-agent"],
    });
    expect(res.body.missing).toEqual([]);
  });

  test("ids are validated and the batch is capped", async () => {
    const bad = await h.call("/artwork/missing", {
      body: { ids: ["nope"] },
      token: h.tokens["pc-agent"],
    });
    expect(bad.status).toBe(400);

    const many = await h.call("/artwork/missing", {
      body: { ids: Array.from({ length: 1001 }, (_, i) => sha256Hex(bytes(i))) },
      token: h.tokens["pc-agent"],
    });
    expect(many.status).toBe(413);
  });
});

describe("catalog references", () => {
  test("a season poster is stored once and shared by every episode of the season", async () => {
    const poster = bytes(20);
    const thumb = bytes(21);
    const posterId = sha256Hex(poster);
    const thumbId = sha256Hex(thumb);
    await put(poster);
    await put(thumb);

    // 24 episodes, one poster.
    const episodes = Array.from({ length: 24 }, (_, i) =>
      episode(i + 1, { artwork: { poster: posterId, thumb: thumbId } }),
    );
    const res = await h.call("/catalog/episodes", {
      body: { episodes },
      token: h.tokens["pc-agent"],
    });
    expect(res.status).toBe(200);
    expect(res.body.upserted).toBe(24);
    expect((await h.store.artworkStats()).count).toBe(2);
  });

  test("the artwork id rides the sync feed to both devices", async () => {
    const poster = bytes(22);
    const posterId = sha256Hex(poster);
    await put(poster);
    await h.call("/catalog/episodes", {
      body: { episodes: [episode(1, { artwork: { poster: posterId } })] },
      token: h.tokens["pc-agent"],
    });

    for (const device of ["ferry-phone", "ferry-tablet"] as const) {
      const res = await h.call("/sync", {
        body: { deviceId: device, cursor: "0", events: [] },
        token: h.tokens[device],
      });
      const change = (res.body as SyncResponse).changes.find(
        (c) => c.kind === "catalog" && c.episodeId === id(1),
      );
      expect(change && "episode" in change ? change.episode.artwork.poster : null).toBe(posterId);
    }
  });

  test("the catalog may reference artwork that has not been uploaded yet", async () => {
    // Upload order is the agent's business; a dangling reference degrades to a
    // placeholder on the device rather than failing the registration.
    const res = await h.call("/catalog/episodes", {
      body: { episodes: [episode(1, { artwork: { poster: sha256Hex(bytes(30)) } })] },
      token: h.tokens["pc-agent"],
    });
    expect(res.status).toBe(200);
  });
});

describe("stats", () => {
  test("reports count, bytes and the budget", async () => {
    await put(bytes(40, 2048));
    await put(bytes(41, 4096));
    const res = await h.call("/artwork/stats", { token: h.tokens["ferry-phone"] });
    expect(res.body.count).toBe(2);
    expect(res.body.bytes).toBe(2048 + 4096);
    expect(res.body.budgetBytes).toBeGreaterThan(0);
  });
});
