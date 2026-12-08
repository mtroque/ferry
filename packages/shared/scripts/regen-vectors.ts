#!/usr/bin/env bun
/**
 * Regenerate packages/shared/testdata/vectors.json.
 *
 * Only needed if the episode-ID algorithm itself changes — which is a breaking change
 * for every stored progress row, so it should essentially never happen.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EPISODE_ID_WHOLE_FILE_LIMIT, episodeIdOfFile } from "../src/episode-id.js";
import { VECTOR_SIZES, vectorBytes, type EpisodeIdVector } from "../src/vectors.js";

const NOTES: Record<number, string> = {
  0: "empty file; size-prefix-only digest",
  1: "single byte, whole-file branch",
  1024: "small file, whole-file branch",
  [8 * 1024 * 1024 - 1]: "largest whole-file input",
  [8 * 1024 * 1024]: "smallest two-chunk input; chunks tile exactly",
  [8 * 1024 * 1024 + 1]: "two chunks with a 1-byte hole in the middle",
  [12 * 1024 * 1024 + 12345]: "ordinary two-chunk case",
};

const dir = await mkdtemp(join(tmpdir(), "ferry-vectors-"));
try {
  const vectors: EpisodeIdVector[] = [];
  for (const sizeBytes of VECTOR_SIZES) {
    const path = join(dir, `vector-${sizeBytes}.bin`);
    await writeFile(path, vectorBytes(sizeBytes));
    vectors.push({
      sizeBytes,
      branch: sizeBytes >= EPISODE_ID_WHOLE_FILE_LIMIT ? "chunks" : "whole",
      episodeId: await episodeIdOfFile(path),
      note: NOTES[sizeBytes] ?? "",
    });
  }
  const out = {
    $comment:
      "Episode-ID test vectors. Files are generated deterministically from " +
      "byte(i) = ((i * 2654435761) + 97) mod 256 - see docs/episode-id.md. " +
      "Regenerate with: bun run --cwd packages/shared regen-vectors",
    algorithm: {
      chunkBytes: 4 * 1024 * 1024,
      wholeFileLimitBytes: EPISODE_ID_WHOLE_FILE_LIMIT,
      digest: "sha256",
      sizePrefix: "uint64_le",
    },
    generator: { multiplier: 2654435761, addend: 97, modulus: 256 },
    vectors,
  };
  const target = new URL("../testdata/vectors.json", import.meta.url);
  await writeFile(target, `${JSON.stringify(out, null, 2)}\n`);
  console.log(`wrote ${vectors.length} vectors`);
} finally {
  await rm(dir, { recursive: true, force: true });
}
