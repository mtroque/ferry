# Episode IDs

An episode's identity is derived from **file content**, never from its path or filename.
This is load-bearing: `ferry-agent maintain` renames and moves nearly every file it
touches, and `cleanup` deletes whole seasons. If identity were path-derived, every
maintenance run would orphan progress rows.

## Algorithm

```
CHUNK = 4 MiB = 4_194_304 bytes

if file_size >= 2 * CHUNK:                 # >= 8 MiB
    digest_input = uint64_le(file_size) || file[0 : CHUNK] || file[size-CHUNK : size]
else:                                      # < 8 MiB: hash the whole file
    digest_input = uint64_le(file_size) || file[0 : size]

id = lowercase_hex( sha256(digest_input) )
```

* `uint64_le(file_size)` is the size as an unsigned 64-bit **little-endian** integer,
  8 bytes, prepended before any file bytes.
* The size prefix means two files that share their first and last 4 MiB but differ in
  length (a truncated download, a differently-muxed copy) never collide.
* At exactly 8 MiB the two chunks tile the file with no overlap and no gap, so the
  boundary case is continuous with both branches.
* A 0-byte file hashes to `sha256(uint64_le(0))` — a valid, stable ID. The agent still
  refuses to register it, because `ffprobe` fails on it.
* The ID is 64 lowercase hex characters. Uppercase is never produced and never accepted.

## Why these chunks

* **First 4 MiB** catches container headers, codec setup and the first GOP — enough to
  distinguish releases of the same episode.
* **Last 4 MiB** catches the tail index/moov atom and the end credits, which differ
  between a batch release and a loose re-encode even when the headers match.
* **Skipping the middle** keeps hashing cheap: 8 MiB of reads per file regardless of
  size, so a 1200-file scan is seek-bound rather than throughput-bound. A full-file
  hash of a 40 GB season would make `scan` unusable on spinning disks.

The tradeoff is explicit: ferry can be fooled by two files with identical length and
identical first and last 4 MiB. For real-world video releases that means they *are* the
same file.

## Implementations

| Language | File | Used by |
|---|---|---|
| TypeScript | [`packages/shared/src/episode-id.ts`](../packages/shared/src/episode-id.ts) | server types, agent `scan` / `maintain` |
| Kotlin | [`android/app/src/main/java/dev/ferry/app/media/EpisodeId.kt`](../android/app/src/main/java/dev/ferry/app/media/EpisodeId.kt) | download verification |

Both read the file in two `pread`-style ranges; neither loads the file into memory. The
TypeScript version streams through `node:crypto`'s incremental hash, the Kotlin version
through `MessageDigest` with a reusable 1 MiB buffer.

## Test vectors

Both implementations must pass the same vectors, committed as
[`packages/shared/testdata/vectors.json`](../packages/shared/testdata/vectors.json).

The vector *files* are not committed — they are up to 12 MiB each. Instead they are
generated deterministically, so TypeScript, Kotlin and Python all produce byte-identical
inputs:

```
byte(i) = ((i * 2654435761) + 97) mod 256        # i is the 0-based byte offset
```

`2654435761` is Knuth's 32-bit golden-ratio multiplier; the arithmetic is done in
unsigned 64-bit and truncated, which every target language does identically. A test
helper materialises each vector file into a temp directory, hashes it, and compares
against the committed ID.

Vector sizes are chosen to pin every branch and boundary:

| Size | What it pins |
|---|---|
| `0` | empty file; size-prefix-only digest |
| `1` | single byte, whole-file branch |
| `1024` | small file, whole-file branch |
| `8388607` (8 MiB − 1) | largest whole-file input |
| `8388608` (8 MiB) | smallest two-chunk input; chunks tile exactly |
| `8388609` (8 MiB + 1) | two chunks with a 1-byte hole in the middle |
| `12595257` (12 MiB + 12345) | ordinary two-chunk case |

Regenerate the committed IDs (only needed if the algorithm itself changes):

```bash
bun run --cwd packages/shared regen-vectors
```

The commands that must stay green:

```bash
bun test packages/shared                        # TypeScript vectors
cd android && ./gradlew :app:testDebugUnitTest  # Kotlin vectors (same JSON)
```

Both test suites load `vectors.json` from this repo — the Kotlin test resolves it
through a Gradle-copied test resource, so the two implementations can never drift onto
different vector sets.
