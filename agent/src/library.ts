/**
 * Reading the library: walking it, parsing its layout, and maintaining the episode-ID
 * index that `serve` and `cleanup` both need.
 *
 * The index is a cache, never an authority. Identity always comes from file content.
 */
import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import {
  SEASON_DIR_PATTERN,
  episodeIdOfFile,
  extOf,
  parseSeasonDirName,
  type ArtworkRefs,
  type MaintenanceMode,
} from "@ferry/shared";
import { VIDEO_EXTENSIONS, type AgentConfig } from "./config.js";
import { probeVideo } from "./ffprobe.js";
import { statePaths } from "./paths.js";

const toPosix = (p: string) => p.replace(/\\/g, "/");

export interface ShowSettings {
  source: MaintenanceMode;
  tmdbId?: number;
}

export interface LibraryEntry {
  episodeId: string;
  /** Absolute path, posix-separated. */
  path: string;
  /** Path relative to its library root, posix-separated. */
  relPath: string;
  libraryRoot: string;
  show: string;
  season: number;
  episode: number;
  title: string;
  sizeBytes: number;
  durationMs: number | null;
  artwork: ArtworkRefs;
}

export interface LibraryIndex {
  builtAt: number;
  entries: LibraryEntry[];
}

export function isVideo(path: string): boolean {
  return VIDEO_EXTENSIONS.includes(extOf(path));
}

/** Every file under `dir`, recursively. Unreadable directories are skipped, not fatal. */
export async function walkFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) out.push(toPosix(full));
    }
  }
  return out.sort();
}

export async function walkVideos(dir: string): Promise<string[]> {
  return (await walkFiles(dir)).filter(isVideo);
}

/**
 * Re-exported from the shared grammar rather than redefined here.
 *
 * It used to be a stricter local copy, `/^Season\s+(\d+)$/i`, which silently made every
 * `Season 19 - Enies Lobby` folder invisible to `scan` and `cleanup` - an entire
 * arc-split show reading as zero episodes. One definition, in `@ferry/shared/naming`.
 */
export { SEASON_DIR_PATTERN };

const EPISODE_TAG_PATTERN = /\bS(\d{1,4})E(\d{1,4})\b/i;

export interface ParsedLibraryPath {
  show: string;
  season: number;
  /** The arc title from the folder name, or null for the bare `Season NN` form. */
  seasonTitle: string | null;
  /** The season folder's name as it is on disk. */
  seasonDir: string;
  episode: number | null;
}

/**
 * `<Show>/<season dir>/<Show> - SxxExx - <title>.<ext>` -> its parts.
 *
 * The season folder may be `Season NN` or `Season NN - <Arc>`; both are the library's
 * convention and both are read. Returns null for anything that does not sit in a season
 * folder at all - a stray file in a show root is reported, never guessed at.
 */
export function parseLibraryPath(libraryRoot: string, file: string): ParsedLibraryPath | null {
  const rel = toPosix(relative(resolve(libraryRoot), resolve(file)));
  if (rel.startsWith("..")) return null;
  const parts = rel.split("/");
  if (parts.length < 3) return null;

  const show = parts[0]!;
  const seasonDir = parts[1]!;
  const parsed = parseSeasonDirName(seasonDir);
  if (!parsed) return null;

  const tag = EPISODE_TAG_PATTERN.exec(parts[parts.length - 1]!);
  return {
    show,
    season: parsed.season,
    seasonTitle: parsed.title,
    seasonDir,
    episode: tag ? Number(tag[2]) : null,
  };
}

/** Title from an episode NFO sidecar, if it has one. */
export async function readNfoTitle(videoPath: string): Promise<string | null> {
  const nfo = videoPath.replace(/\.[^./]+$/, ".nfo");
  try {
    const text = await readFile(nfo, "utf8");
    const match = /<title>([\s\S]*?)<\/title>/i.exec(text);
    return match ? decodeXml(match[1]!.trim()) : null;
  } catch {
    return null;
  }
}

export function decodeXml(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

export function encodeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** `show.json` in the show's folder decides which maintenance mode applies. */
export async function readShowSettings(showDir: string): Promise<ShowSettings | null> {
  try {
    const raw = JSON.parse(await readFile(join(showDir, "show.json"), "utf8"));
    if (raw?.source !== "local" && raw?.source !== "tmdb") return null;
    return {
      source: raw.source,
      ...(typeof raw.tmdbId === "number" ? { tmdbId: raw.tmdbId } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Season numbers present in a show folder, under either naming convention.
 *
 * This is what makes the validator's "a run may only create a season that does not
 * exist yet" rule actually bite on an arc-split library: with the old strict pattern
 * `Season 19 - Enies Lobby` was not seen, so season 19 looked free.
 */
export async function listSeasons(showDir: string): Promise<number[]> {
  try {
    const entries = await readdir(showDir, { withFileTypes: true });
    return [
      ...new Set(
        entries
          .filter((e) => e.isDirectory())
          .map((e) => parseSeasonDirName(e.name))
          .filter((p): p is NonNullable<typeof p> => p !== null)
          .map((p) => p.season),
      ),
    ].sort((a, b) => a - b);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Probe + ID cache
// ---------------------------------------------------------------------------

interface CacheEntry {
  episodeId: string;
  durationMs: number | null;
  sizeBytes: number;
  mtimeMs: number;
}

export class ProbeCache {
  private entries = new Map<string, CacheEntry>();

  constructor(private readonly file: string) {}

  static async open(stateDir: string): Promise<ProbeCache> {
    const cache = new ProbeCache(statePaths(stateDir).probeCacheFile);
    try {
      const raw = JSON.parse(await readFile(cache.file, "utf8"));
      for (const [key, value] of Object.entries(raw ?? {})) {
        cache.entries.set(key, value as CacheEntry);
      }
    } catch {
      // A missing or corrupt cache just means a slower scan.
    }
    return cache;
  }

  async save(): Promise<void> {
    await writeFile(this.file, JSON.stringify(Object.fromEntries(this.entries), null, 0));
  }

  /**
   * Episode ID and duration for a file, hashing and probing only when the path, size
   * or mtime changed. Identity is still content-derived — the cache key just avoids
   * re-reading 8 MiB of a file we have already hashed at this exact size and mtime.
   */
  async measure(
    path: string,
    opts: { ffprobePath: string; probe: boolean },
  ): Promise<{ episodeId: string; durationMs: number | null }> {
    const info = await stat(path);
    const key = toPosix(path);
    const hit = this.entries.get(key);
    if (hit && hit.sizeBytes === info.size && hit.mtimeMs === Math.round(info.mtimeMs)) {
      if (!opts.probe || hit.durationMs !== null) return { episodeId: hit.episodeId, durationMs: hit.durationMs };
    }

    const episodeId = await episodeIdOfFile(path);
    let durationMs: number | null = hit?.durationMs ?? null;
    if (opts.probe) {
      const probed = await probeVideo(opts.ffprobePath, path);
      durationMs = probed.ok ? probed.durationMs : null;
    }
    this.entries.set(key, {
      episodeId,
      durationMs,
      sizeBytes: info.size,
      mtimeMs: Math.round(info.mtimeMs),
    });
    return { episodeId, durationMs };
  }
}

// ---------------------------------------------------------------------------
// Index
// ---------------------------------------------------------------------------

/**
 * Season artwork beside the episodes.
 *
 * Takes the season folder's real name rather than rebuilding `Season NN`: the folder may
 * be `Season 19 - Enies Lobby`, and reconstructing the name would look in a directory
 * that does not exist and silently report no artwork.
 */
async function artworkFor(libraryRoot: string, show: string, seasonDir: string): Promise<ArtworkRefs> {
  const dir = `${show}/${seasonDir}`;
  const refs: ArtworkRefs = {};
  for (const [field, file] of [["poster", "poster.jpg"], ["thumb", "thumb.jpg"]] as const) {
    try {
      await stat(join(libraryRoot, dir, file));
      refs[field] = `${dir}/${file}`;
    } catch {
      // No artwork yet: the phone falls back to a placeholder.
    }
  }
  return refs;
}

export interface BuildIndexOptions {
  probe?: boolean;
  onFile?: (path: string, index: number, total: number) => void;
}

export async function buildIndex(
  config: AgentConfig,
  options: BuildIndexOptions = {},
): Promise<{ index: LibraryIndex; skipped: { path: string; reason: string }[] }> {
  const cache = await ProbeCache.open(config.stateDir);
  const entries: LibraryEntry[] = [];
  const skipped: { path: string; reason: string }[] = [];

  for (const root of config.libraryRoots) {
    const videos = await walkVideos(root);
    for (const [i, path] of videos.entries()) {
      options.onFile?.(path, i, videos.length);
      const parsed = parseLibraryPath(root, path);
      if (!parsed) {
        skipped.push({ path, reason: "not inside a <Show>/Season NN/ folder" });
        continue;
      }
      if (parsed.episode === null) {
        skipped.push({ path, reason: "filename has no SxxExx tag" });
        continue;
      }
      let measured;
      try {
        measured = await cache.measure(path, { ffprobePath: config.ffprobePath, probe: options.probe ?? true });
      } catch (e) {
        skipped.push({ path, reason: `could not read: ${(e as Error).message}` });
        continue;
      }
      const info = await stat(path);
      const nfoTitle = await readNfoTitle(path);
      entries.push({
        episodeId: measured.episodeId,
        path: toPosix(path),
        relPath: toPosix(relative(resolve(root), resolve(path))),
        libraryRoot: toPosix(resolve(root)),
        show: parsed.show,
        season: parsed.season,
        episode: parsed.episode,
        title: nfoTitle ?? titleFromFilename(path),
        sizeBytes: info.size,
        durationMs: measured.durationMs,
        artwork: await artworkFor(root, parsed.show, parsed.seasonDir),
      });
    }
  }

  await cache.save();
  return { index: { builtAt: Date.now(), entries }, skipped };
}

/** `<Show> - S04E01 - <title>.mkv` -> `<title>`; falls back to the bare filename. */
export function titleFromFilename(path: string): string {
  const name = toPosix(path).split("/").pop() ?? path;
  const stem = name.replace(/\.[^./]+$/, "");
  const match = /\s-\s[Ss]\d{1,4}[Ee]\d{1,4}\s-\s(.+)$/.exec(stem);
  return match ? match[1]!.trim() : stem;
}

export async function saveIndex(stateDir: string, index: LibraryIndex): Promise<void> {
  await writeFile(statePaths(stateDir).indexFile, `${JSON.stringify(index, null, 2)}\n`);
}

export async function loadIndex(stateDir: string): Promise<LibraryIndex | null> {
  try {
    return JSON.parse(await readFile(statePaths(stateDir).indexFile, "utf8")) as LibraryIndex;
  } catch {
    return null;
  }
}

export function indexByEpisodeId(index: LibraryIndex): Map<string, LibraryEntry> {
  return new Map(index.entries.map((e) => [e.episodeId, e]));
}
