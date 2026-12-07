/**
 * Content-derived episode identity.
 *
 *   CHUNK = 4 MiB
 *   size >= 2 * CHUNK : sha256( uint64_le(size) || first CHUNK || last CHUNK )
 *   size <  2 * CHUNK : sha256( uint64_le(size) || whole file )
 *
 * The ID never depends on the path or filename, so `maintain` can rename and move
 * every file in the library without orphaning a progress row.
 *
 * Mirrored in Kotlin at android/app/src/main/java/dev/ferry/app/media/EpisodeId.kt.
 * Both implementations are pinned by packages/shared/testdata/vectors.json.
 */
import { createHash } from "node:crypto";
import { open, stat } from "node:fs/promises";

export const EPISODE_ID_CHUNK_BYTES = 4 * 1024 * 1024;
export const EPISODE_ID_WHOLE_FILE_LIMIT = 2 * EPISODE_ID_CHUNK_BYTES;

const READ_BUFFER_BYTES = 1024 * 1024;

/** 8-byte little-endian unsigned size prefix. */
export function sizePrefix(sizeBytes: number | bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(sizeBytes), true);
  return out;
}

export function isEpisodeId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

/** Episode ID of an in-memory buffer. Used by tests and by small-file paths. */
export function episodeIdOfBytes(bytes: Uint8Array): string {
  const hash = createHash("sha256");
  hash.update(sizePrefix(bytes.byteLength));
  if (bytes.byteLength >= EPISODE_ID_WHOLE_FILE_LIMIT) {
    hash.update(bytes.subarray(0, EPISODE_ID_CHUNK_BYTES));
    hash.update(bytes.subarray(bytes.byteLength - EPISODE_ID_CHUNK_BYTES));
  } else {
    hash.update(bytes);
  }
  return hash.digest("hex");
}

/**
 * Episode ID of a file on disk. Reads at most 8 MiB regardless of file size, in
 * 1 MiB chunks, so a large scan stays seek-bound rather than throughput-bound.
 */
export async function episodeIdOfFile(path: string): Promise<string> {
  const info = await stat(path);
  if (!info.isFile()) throw new Error(`not a regular file: ${path}`);
  const size = info.size;

  const hash = createHash("sha256");
  hash.update(sizePrefix(size));

  const handle = await open(path, "r");
  try {
    const buf = Buffer.allocUnsafe(READ_BUFFER_BYTES);
    const feed = async (start: number, length: number) => {
      let offset = start;
      let remaining = length;
      while (remaining > 0) {
        const want = Math.min(remaining, READ_BUFFER_BYTES);
        const { bytesRead } = await handle.read(buf, 0, want, offset);
        if (bytesRead === 0) {
          throw new Error(`unexpected EOF reading ${path} at offset ${offset}`);
        }
        hash.update(buf.subarray(0, bytesRead));
        offset += bytesRead;
        remaining -= bytesRead;
      }
    };

    if (size >= EPISODE_ID_WHOLE_FILE_LIMIT) {
      await feed(0, EPISODE_ID_CHUNK_BYTES);
      await feed(size - EPISODE_ID_CHUNK_BYTES, EPISODE_ID_CHUNK_BYTES);
    } else {
      await feed(0, size);
    }
  } finally {
    await handle.close();
  }

  return hash.digest("hex");
}
