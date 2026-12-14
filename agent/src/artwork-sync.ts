/**
 * Pushing artwork to the server, so the library is browsable with the PC off.
 *
 * The library on disk holds full-size artwork - 1000x1500 posters rendered by
 * `maintain`. Those are far too big to ship to a phone and far too big to park in a
 * free-tier database, so this module makes a small derivative of each one, names it by
 * the sha256 of the *derivative's* bytes, and uploads only what the server says it is
 * missing.
 *
 * Content addressing does most of the work:
 *
 *   * a season poster shared by 24 episodes is one blob, uploaded once;
 *   * a re-run of `maintain` that changed no artwork uploads nothing at all;
 *   * the devices cache by hash for ever, because bytes under a hash cannot change.
 *
 * The derivatives are cached in the state directory, never in the media tree.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  ARTWORK_BUDGETS,
  ARTWORK_MAX_BYTES,
  type ArtworkKind,
  type ArtworkRefs,
} from "@ferry/shared";
import type { AgentConfig } from "./config.js";
import { run } from "./ffprobe.js";
import { atomicWriteFile, atomicWriteJson } from "./fs-utils.js";
import type { LibraryEntry } from "./library.js";
import type { Logger } from "./log.js";
import { statePaths } from "./paths.js";
import type { FerryServerClient } from "./server-client.js";

/** Quality ladder, applied as offsets from the budget's starting quality. */
const QUALITY_STEPS = [0, -8, -16, -24, -32];

export interface PreparedArtwork {
  id: string;
  kind: ArtworkKind;
  bytes: Uint8Array;
  /** The library file it was derived from. */
  source: string;
}

interface CacheEntry {
  id: string;
  sizeBytes: number;
  mtimeMs: number;
  /** Byte length of the derivative, for the log line. */
  outBytes: number;
}

type Cache = Record<string, CacheEntry>;

function artworkDir(stateDir: string): string {
  return join(statePaths(stateDir).root, "artwork");
}

function cacheFile(stateDir: string): string {
  return join(artworkDir(stateDir), "cache.json");
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function loadCache(stateDir: string): Promise<Cache> {
  try {
    return JSON.parse(await readFile(cacheFile(stateDir), "utf8")) as Cache;
  } catch {
    // A missing or corrupt cache costs one re-encode, nothing more.
    return {};
  }
}

async function saveCache(stateDir: string, cache: Cache): Promise<void> {
  await atomicWriteJson(cacheFile(stateDir), cache, 0);
}

/**
 * ImageMagick arguments for one derivative.
 *
 * `-resize WxH^` then `-extent` centre-crops to the exact budget box, so a 1000x1500
 * poster and a 16:9 thumb both come out at the size the app lays out for. `-strip`
 * drops EXIF, which is both bytes and metadata nobody asked to upload.
 *
 * Exposed separately from the spawn so a test can assert the sizing without needing
 * ImageMagick installed.
 */
export function deriveArgs(
  magickPath: string,
  source: string,
  out: string,
  kind: ArtworkKind,
  quality: number,
): string[] {
  const budget = ARTWORK_BUDGETS[kind];
  return [
    magickPath,
    source,
    "-auto-orient",
    "-strip",
    "-resize",
    `${budget.width}x${budget.height}^`,
    "-gravity",
    "center",
    "-extent",
    `${budget.width}x${budget.height}`,
    "-interlace",
    "JPEG",
    "-sampling-factor",
    "4:2:0",
    "-quality",
    String(quality),
    out,
  ];
}

/**
 * Make one derivative, stepping the quality down until it is under budget.
 *
 * Returns null when ImageMagick is missing or the source is unreadable - artwork is a
 * nicety, and a failed poster must never fail a scan.
 */
export async function derive(
  config: AgentConfig,
  source: string,
  kind: ArtworkKind,
  log: Logger,
): Promise<PreparedArtwork | null> {
  const budget = ARTWORK_BUDGETS[kind];
  const dir = artworkDir(config.stateDir);
  await mkdir(dir, { recursive: true });
  const scratch = join(dir, `scratch-${kind}-${process.pid}-${randomUUID().slice(0, 8)}.jpg`);

  let best: Uint8Array | null = null;
  try {
    for (const step of QUALITY_STEPS) {
      const quality = Math.max(40, budget.quality + step);
      const result = await run(deriveArgs(config.magickPath, source, scratch, kind, quality), {
        timeoutMs: 60_000,
      });
      if (result.code !== 0) {
        log.warn(
          `artwork: could not derive ${kind} from ${source}: ${result.stderr.trim().slice(0, 160)}`,
        );
        return null;
      }
      best = new Uint8Array(await readFile(scratch));
      if (best.byteLength <= budget.targetBytes) break;
    }
  } finally {
    await rm(scratch, { force: true }).catch(() => undefined);
  }
  if (!best) return null;

  if (best.byteLength > ARTWORK_MAX_BYTES) {
    // Would be refused by the server anyway; say so here rather than as a 413.
    log.warn(
      `artwork: ${kind} from ${source} is ${best.byteLength} bytes even at minimum quality ` +
        `(cap ${ARTWORK_MAX_BYTES}); skipping it`,
    );
    return null;
  }

  const id = sha256Hex(best);
  // Keep the bytes under their hash so a later run can upload without re-encoding.
  await atomicWriteFile(join(dir, `${id}.jpg`), best);
  return { id, kind, bytes: best, source };
}

export interface ArtworkSyncResult {
  /** `<libraryRoot> <show> <season>` -> the ids to put in the catalog. */
  refs: Map<string, ArtworkRefs>;
  prepared: number;
  uploaded: number;
  uploadedBytes: number;
  skipped: number;
}

/** The key a series season's artwork is looked up by. */
export function seasonKey(entry: Pick<LibraryEntry, "libraryRoot" | "show" | "season">): string {
  return `${entry.libraryRoot} ${entry.show} ${entry.season}`;
}

/**
 * The key an entry's artwork is looked up by.
 *
 * Series episodes share artwork per season; movies can each have their own poster
 * even within the same franchise, so movies are keyed per episodeId while identical
 * source poster files are still derived and uploaded only once.
 */
export function artworkKey(
  entry: Pick<LibraryEntry, "libraryRoot" | "show" | "season" | "episodeId" | "mediaType">,
): string {
  return entry.mediaType === "movie" ? `movie:${entry.episodeId}` : seasonKey(entry);
}

/**
 * Derive, upload and map artwork for every season in the index.
 *
 * `client` may be null, which prepares the derivatives and fills in the refs without
 * touching the network - that is what `scan --no-register` does, and what the tests use.
 */
export async function syncArtwork(
  config: AgentConfig,
  log: Logger,
  entries: LibraryEntry[],
  client: FerryServerClient | null,
): Promise<ArtworkSyncResult> {
  const result: ArtworkSyncResult = {
    refs: new Map(),
    prepared: 0,
    uploaded: 0,
    uploadedBytes: 0,
    skipped: 0,
  };

  const cache = await loadCache(config.stateDir);
  const dir = artworkDir(config.stateDir);

  // Series share artwork per season; movies are keyed individually so each movie in a
  // franchise can carry its own poster (falling back to the franchise poster).
  const units = new Map<string, LibraryEntry>();
  for (const entry of entries) {
    const key = artworkKey(entry);
    if (!units.has(key)) units.set(key, entry);
  }

  const prepared = new Map<string, PreparedArtwork>();

  for (const [key, entry] of units) {
    const refs: ArtworkRefs = {};
    // Series only sync `poster`; movies may also carry a distinct franchise-level poster
    // in `thumb` (derived at 2:3 poster dimensions rather than 16:9).
    const kinds = entry.mediaType === "movie" ? (["poster", "thumb"] as const) : (["poster"] as const);
    for (const kind of kinds) {
      // A library entry's `artwork` still holds library-relative *paths*; this module
      // is the boundary where a path becomes a content hash.
      const rel = entry.artwork[kind];
      if (!rel) continue;
      const source = join(entry.libraryRoot, rel);

      let info;
      try {
        info = await stat(source);
      } catch {
        result.skipped += 1;
        continue;
      }

      const deriveKind: ArtworkKind = entry.mediaType === "movie" && kind === "thumb" ? "poster" : kind;
      const cacheKey = `${deriveKind}:${source}`;
      const hit = cache[cacheKey];
      if (hit && hit.sizeBytes === info.size && hit.mtimeMs === Math.round(info.mtimeMs)) {
        refs[kind] = hit.id;
        continue;
      }

      const made = await derive(config, source, deriveKind, log);
      if (!made) {
        result.skipped += 1;
        continue;
      }
      prepared.set(made.id, made);
      refs[kind] = made.id;
      result.prepared += 1;
      cache[cacheKey] = {
        id: made.id,
        sizeBytes: info.size,
        mtimeMs: Math.round(info.mtimeMs),
        outBytes: made.bytes.byteLength,
      };
    }
    if (refs.poster !== undefined || refs.thumb !== undefined) result.refs.set(key, refs);
  }

  await saveCache(config.stateDir, cache);

  if (!client) return result;

  // Ask before uploading: a re-run that changed nothing transfers nothing.
  const referenced = [
    ...new Set(
      [...result.refs.values()].flatMap(
        (refs) => [refs.poster, refs.thumb].filter((id): id is string => id !== undefined),
      ),
    ),
  ];
  if (referenced.length === 0) return result;

  const missing = await client.artworkMissing(referenced);
  log.info(`artwork: ${referenced.length} referenced, ${missing.length} to upload`);

  for (const id of missing) {
    // Either freshly derived this run, or sitting in the cache from a previous one.
    let bytes = prepared.get(id)?.bytes;
    if (!bytes) {
      try {
        bytes = new Uint8Array(await readFile(join(dir, `${id}.jpg`)));
      } catch {
        log.warn(`artwork: ${id.slice(0, 12)} is referenced but its bytes are gone locally`);
        result.skipped += 1;
        continue;
      }
    }
    try {
      await client.putArtwork(id, bytes);
      result.uploaded += 1;
      result.uploadedBytes += bytes.byteLength;
    } catch (e) {
      // An artwork upload failure must not fail the catalog push.
      log.warn(`artwork: upload of ${id.slice(0, 12)} failed: ${(e as Error).message}`);
      result.skipped += 1;
    }
  }

  if (result.uploaded > 0) {
    log.info(
      `artwork: uploaded ${result.uploaded} blob(s), ${(result.uploadedBytes / 1024).toFixed(0)} KiB`,
    );
  }
  return result;
}
