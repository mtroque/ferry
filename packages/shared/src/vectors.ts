/**
 * Deterministic byte generator for the episode-ID test vectors.
 *
 *   byte(i) = ((i * 2654435761) + 97) mod 256
 *
 * 2654435761 is Knuth's 32-bit golden-ratio multiplier. The arithmetic is done in
 * unsigned 64-bit and truncated to a byte, which TypeScript (via BigInt), Kotlin
 * (via Long) and Python all do identically — so all three materialise byte-identical
 * vector files without committing 12 MiB blobs to the repo.
 */
export const VECTOR_MULTIPLIER = 2654435761n;
export const VECTOR_ADDEND = 97n;

/** Sizes chosen to pin every branch and boundary of the ID algorithm. */
export const VECTOR_SIZES = [
  0, // empty file: size-prefix-only digest
  1, // single byte, whole-file branch
  1024, // small file, whole-file branch
  8 * 1024 * 1024 - 1, // largest whole-file input
  8 * 1024 * 1024, // smallest two-chunk input; chunks tile exactly
  8 * 1024 * 1024 + 1, // two chunks with a 1-byte hole
  12 * 1024 * 1024 + 12345, // ordinary two-chunk case
] as const;

/**
 * `(i * 2654435761 + 97) mod 256` without bignum arithmetic.
 *
 * A product's low byte depends only on the operands' low bytes, and
 * 2654435761 mod 256 == 177, so the definition collapses to
 * `((i mod 256) * 177 + 97) mod 256` — exactly equal, and fast enough to
 * materialise a 12 MiB vector file in a test.
 */
export const VECTOR_MULTIPLIER_LOW = Number(VECTOR_MULTIPLIER % 256n); // 177

export function vectorByte(index: number): number {
  return ((index & 0xff) * VECTOR_MULTIPLIER_LOW + Number(VECTOR_ADDEND)) & 0xff;
}

export function vectorBytes(size: number, into?: Uint8Array, startIndex = 0): Uint8Array {
  const out = into ?? new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = vectorByte(startIndex + i);
  return out;
}

export interface EpisodeIdVector {
  sizeBytes: number;
  /** "whole" (< 8 MiB) or "chunks" (>= 8 MiB) */
  branch: "whole" | "chunks";
  episodeId: string;
  note: string;
}
