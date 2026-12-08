import { describe, expect, test, afterAll } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EPISODE_ID_WHOLE_FILE_LIMIT,
  episodeIdOfBytes,
  episodeIdOfFile,
  isEpisodeId,
  sizePrefix,
} from "../src/episode-id.js";
import { vectorBytes, vectorByte, VECTOR_SIZES } from "../src/vectors.js";
import vectorsJson from "../testdata/vectors.json";

const dir = await mkdtemp(join(tmpdir(), "ferry-episode-id-"));
afterAll(() => rm(dir, { recursive: true, force: true }));

describe("committed test vectors", () => {
  test("cover every size the generator declares", () => {
    expect(vectorsJson.vectors.map((v) => v.sizeBytes)).toEqual([...VECTOR_SIZES]);
  });

  for (const vector of vectorsJson.vectors) {
    test(`${vector.sizeBytes} bytes (${vector.branch}): ${vector.note}`, async () => {
      const path = join(dir, `vector-${vector.sizeBytes}.bin`);
      await writeFile(path, vectorBytes(vector.sizeBytes));
      expect(await episodeIdOfFile(path)).toBe(vector.episodeId);
      expect(isEpisodeId(vector.episodeId)).toBe(true);
      expect(vector.branch).toBe(
        vector.sizeBytes >= EPISODE_ID_WHOLE_FILE_LIMIT ? "chunks" : "whole",
      );
    });
  }
});

describe("the algorithm itself", () => {
  test("size prefix is 8-byte little-endian", () => {
    expect([...sizePrefix(1)]).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
    expect([...sizePrefix(256)]).toEqual([0, 1, 0, 0, 0, 0, 0, 0]);
  });

  test("the file and in-memory implementations agree", async () => {
    for (const size of [0, 1, 1024, EPISODE_ID_WHOLE_FILE_LIMIT, EPISODE_ID_WHOLE_FILE_LIMIT + 7]) {
      const bytes = vectorBytes(size);
      const path = join(dir, `agree-${size}.bin`);
      await writeFile(path, bytes);
      expect(await episodeIdOfFile(path)).toBe(episodeIdOfBytes(bytes));
    }
  });

  test("the size prefix separates files that share both chunks", () => {
    // Same first and last 4 MiB, different length: the middle byte is never hashed,
    // so only the size prefix can tell these apart.
    const a = vectorBytes(EPISODE_ID_WHOLE_FILE_LIMIT + 1);
    const b = vectorBytes(EPISODE_ID_WHOLE_FILE_LIMIT + 2);
    b.set(a.subarray(0, 4 * 1024 * 1024), 0);
    b.set(a.subarray(a.length - 4 * 1024 * 1024), b.length - 4 * 1024 * 1024);
    expect(episodeIdOfBytes(a)).not.toBe(episodeIdOfBytes(b));
  });

  test("renaming a file cannot change its ID", async () => {
    const bytes = vectorBytes(4096);
    const a = join(dir, "[Group] Thing [1080p][AB12CD34].mkv");
    const b = join(dir, "One Piece - S12E03 - Post-Enies Lobby 03.mkv");
    await writeFile(a, bytes);
    await writeFile(b, bytes);
    expect(await episodeIdOfFile(a)).toBe(await episodeIdOfFile(b));
  });

  test("a one-byte change inside the first chunk changes the ID", async () => {
    const bytes = vectorBytes(1024);
    const mutated = new Uint8Array(bytes);
    mutated[500] = (mutated[500]! + 1) & 0xff;
    expect(episodeIdOfBytes(bytes)).not.toBe(episodeIdOfBytes(mutated));
  });

  test("isEpisodeId rejects uppercase, short and non-hex values", () => {
    const valid = vectorsJson.vectors[0]!.episodeId;
    expect(isEpisodeId(valid)).toBe(true);
    expect(isEpisodeId(valid.toUpperCase())).toBe(false);
    expect(isEpisodeId(valid.slice(0, 63))).toBe(false);
    expect(isEpisodeId(`${valid.slice(0, 63)}z`)).toBe(false);
    expect(isEpisodeId(undefined)).toBe(false);
  });
});

describe("vector byte generator", () => {
  test("matches the documented definition without bignum truncation", () => {
    for (const i of [0, 1, 2, 255, 256, 4095, 1_000_000, 12_595_256]) {
      const reference = Number(((BigInt(i) * 2654435761n + 97n) % 256n));
      expect(vectorByte(i)).toBe(reference);
    }
  });

  test("vectorBytes is a pure function of the offset", () => {
    expect([...vectorBytes(4)]).toEqual([97, 18, 195, 116]);
  });
});
