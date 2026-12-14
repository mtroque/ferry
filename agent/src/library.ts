/**
 * Reading the library: walking it, parsing its layout, and maintaining the episode-ID
 * index that `serve` and `cleanup` both need.
 *
 * The index is a cache, never an authority. Identity always comes from file content.
 */
import { readFile, readdir, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import {
  SEASON_DIR_PATTERN,
  episodeIdOfFile,
  extOf,
  parseSeasonDirName,
  type ArtworkRefs,
  type MaintenanceMode,
  type MediaType,
} from "@ferry/shared";
import { VIDEO_EXTENSIONS, type AgentConfig } from "./config.js";
import { probeVideo } from "./ffprobe.js";
import { atomicWriteJson, toPosix } from "./fs-utils.js";
import { statePaths } from "./paths.js";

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
  /** Distinguishes episodic series from standalone movies or movie franchises. */
  mediaType?: MediaType;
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

export interface ParsedMoviePath {
  /** Franchise/collection name (e.g. "MCU") or the movie's own title when standalone. */
  show: string;
  /** Human-readable movie title derived from the movie folder or filename. */
  title: string;
  /** Explicit leading sort number if present (e.g. `01 - Iron Man (2008).mkv` -> 1). */
  orderHint: number | null;
  /** Release year if present in the title/filename (e.g. `(2008)` -> 2008). */
  yearHint: number | null;
}

const LEADING_ORDER_PATTERN = /^(\d{1,3})\s*(?:[-.)]\s+|\s+-\s+)(.+)$/;
const YEAR_HINT_PATTERN = /(?:^|[\s.(])((?:19|20)\d{2})(?:[\s.)]|$)/;

function cleanMovieLabel(raw: string): { title: string; orderHint: number | null; yearHint: number | null } {
  const trimmed = raw.trim();
  const orderMatch = LEADING_ORDER_PATTERN.exec(trimmed);
  const orderHint = orderMatch ? Number(orderMatch[1]) : null;
  const title = (orderMatch ? orderMatch[2]! : trimmed).trim() || trimmed;
  const yearMatch = YEAR_HINT_PATTERN.exec(title);
  const yearHint = yearMatch ? Number(yearMatch[1]) : null;
  return { title, orderHint, yearHint };
}

/**
 * Parse a video path inside a movie library root.
 *
 * Supported layouts:
 * - `<Movie>.mkv` -> standalone movie (`show === title`)
 * - `<Movie>/<Movie>.mkv` -> standalone movie (`show === title`)
 * - `<Franchise>/<Movie>.mkv` -> movie in a franchise (`show = Franchise`)
 * - `<Franchise>/<Movie>/<file>.mkv` -> movie in a franchise (`show = Franchise`, `title = Movie`)
 */
export function parseMoviePath(movieRoot: string, file: string): ParsedMoviePath | null {
  const rel = toPosix(relative(resolve(movieRoot), resolve(file)));
  if (rel.startsWith("..") || rel.length === 0) return null;
  const parts = rel.split("/").filter((p) => p.length > 0);
  if (parts.length === 0) return null;

  const fileStem = parts[parts.length - 1]!.replace(/\.[^./]+$/, "");
  if (parts.length === 1) {
    const cleaned = cleanMovieLabel(fileStem);
    return {
      show: cleaned.title,
      title: cleaned.title,
      orderHint: cleaned.orderHint,
      yearHint: cleaned.yearHint,
    };
  }

  if (parts.length === 2) {
    const dirName = parts[0]!;
    const cleaned = cleanMovieLabel(fileStem);
    return {
      show: dirName,
      title: cleaned.title,
      orderHint: cleaned.orderHint,
      yearHint: cleaned.yearHint,
    };
  }

  // `<Franchise>/<Movie Folder>/<file>.mkv` (or deeper): the top-level directory is
  // the franchise, and the second directory names the individual movie.
  const franchise = parts[0]!;
  const movieFolder = parts[1]!;
  const cleaned = cleanMovieLabel(movieFolder);
  return {
    show: franchise,
    title: cleaned.title,
    orderHint: cleaned.orderHint,
    yearHint: cleaned.yearHint,
  };
}

/** True when a configured root should be scanned as a movie library. */
export function isMovieRootPath(root: string, explicitMovieRoots: readonly string[] = []): boolean {
  const resolved = resolve(root);
  if (explicitMovieRoots.some((m) => resolve(m) === resolved)) return true;
  return basename(resolved).toLowerCase() === "movies";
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
    await atomicWriteJson(this.file, Object.fromEntries(this.entries), 0);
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
    const unchanged =
      hit !== undefined && hit.sizeBytes === info.size && hit.mtimeMs === Math.round(info.mtimeMs);
    if (unchanged) {
      if (!opts.probe || hit.durationMs !== null) return { episodeId: hit.episodeId, durationMs: hit.durationMs };
    }

    const episodeId = await episodeIdOfFile(path);
    // Only reuse cached durationMs if the file itself didn't change (we only fell through
    // because opts.probe was true and durationMs was null); a changed file must not inherit
    // the previous file's duration when probe is false.
    let durationMs: number | null = unchanged ? hit.durationMs : null;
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
 * Show-level poster (`<Show>/poster.jpg`).
 *
 * Season and episode thumbnails/posters are no longer generated or synced; every
 * episode of a show shares the show's poster.
 */
async function artworkFor(libraryRoot: string, show: string): Promise<ArtworkRefs> {
  const file = `${show}/poster.jpg`;
  try {
    await stat(join(libraryRoot, file));
    return { poster: file };
  } catch {
    return {};
  }
}

/**
 * Per-movie poster with franchise fallback, plus optional franchise group poster.
 *
 * Checks, in order of specificity for the individual movie's `poster`:
 * 1. `<videoStem>-poster.jpg` or `<videoStem>.jpg` alongside the movie file
 * 2. `<videoDir>/poster.jpg` (when the movie sits in its own folder)
 * 3. `<show>/poster.jpg` (franchise-level fallback poster)
 *
 * When a movie has its own per-movie poster AND a distinct franchise-level
 * `<show>/poster.jpg` also exists, the franchise poster is carried in `thumb`
 * (derived at 2:3 poster dimensions in `artwork-sync.ts`) so the app can show
 * the franchise poster on the collection header/list item while each movie row
 * shows its own poster — without requiring a server schema change.
 */
async function movieArtworkFor(movieRoot: string, file: string, show: string): Promise<ArtworkRefs> {
  const resolvedRoot = resolve(movieRoot);
  const resolvedFile = resolve(file);
  const videoDir = dirname(resolvedFile);
  const stemPath = resolvedFile.replace(/\.[^./\\]+$/, "");
  const franchisePosterAbs = resolve(join(resolvedRoot, show, "poster.jpg"));

  const candidates: string[] = [
    `${stemPath}-poster.jpg`,
    `${stemPath}.jpg`,
  ];
  if (videoDir !== resolvedRoot) {
    candidates.push(join(videoDir, "poster.jpg"));
  }
  candidates.push(franchisePosterAbs);

  let posterRel: string | undefined;
  let posterAbs: string | undefined;
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const abs = resolve(candidate);
    if (seen.has(abs)) continue;
    seen.add(abs);
    try {
      await stat(abs);
      const rel = toPosix(relative(resolvedRoot, abs));
      if (!rel.startsWith("..")) {
        posterRel = rel;
        posterAbs = abs;
        break;
      }
    } catch {
      // Try the next fallback.
    }
  }

  if (!posterRel) return {};

  const refs: ArtworkRefs = { poster: posterRel };
  if (posterAbs !== franchisePosterAbs) {
    try {
      await stat(franchisePosterAbs);
      const rel = toPosix(relative(resolvedRoot, franchisePosterAbs));
      if (!rel.startsWith("..")) refs.thumb = rel;
    } catch {
      // No distinct franchise-level poster; the app falls back to the first movie's poster.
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

  const explicitMovies = config.movieRoots ?? [];
  const seenRoots = new Set<string>();
  const roots: { path: string; kind: MediaType }[] = [];
  for (const root of config.libraryRoots) {
    const key = resolve(root);
    if (seenRoots.has(key)) continue;
    seenRoots.add(key);
    roots.push({
      path: root,
      kind: isMovieRootPath(root, explicitMovies) ? "movie" : "series",
    });
  }
  for (const root of explicitMovies) {
    const key = resolve(root);
    if (seenRoots.has(key)) continue;
    seenRoots.add(key);
    roots.push({ path: root, kind: "movie" });
  }

  for (const { path: root, kind } of roots) {
    const videos = await walkVideos(root);
    if (kind === "movie") {
      interface PendingMovie {
        entry: LibraryEntry;
        orderHint: number | null;
        yearHint: number | null;
      }
      const byShow = new Map<string, PendingMovie[]>();
      for (const [i, path] of videos.entries()) {
        options.onFile?.(path, i, videos.length);
        const parsed = parseMoviePath(root, path);
        if (!parsed) {
          skipped.push({ path, reason: "could not parse movie path" });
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
        const entry: LibraryEntry = {
          episodeId: measured.episodeId,
          path: toPosix(path),
          relPath: toPosix(relative(resolve(root), resolve(path))),
          libraryRoot: toPosix(resolve(root)),
          show: parsed.show,
          mediaType: "movie",
          season: 0,
          episode: 1,
          title: nfoTitle ?? parsed.title,
          sizeBytes: info.size,
          durationMs: measured.durationMs,
          artwork: await movieArtworkFor(root, path, parsed.show),
        };
        const group = byShow.get(parsed.show) ?? [];
        group.push({ entry, orderHint: parsed.orderHint, yearHint: parsed.yearHint });
        byShow.set(parsed.show, group);
      }

      // Assign deterministic 1..N ordering within each franchise: explicit leading numbers
      // first, then release year, then title.
      for (const group of byShow.values()) {
        group.sort((a, b) => {
          const orderA = a.orderHint ?? Number.POSITIVE_INFINITY;
          const orderB = b.orderHint ?? Number.POSITIVE_INFINITY;
          if (orderA !== orderB) return orderA - orderB;
          const yearA = a.yearHint ?? Number.POSITIVE_INFINITY;
          const yearB = b.yearHint ?? Number.POSITIVE_INFINITY;
          if (yearA !== yearB) return yearA - yearB;
          return (
            a.entry.title.localeCompare(b.entry.title) ||
            a.entry.relPath.localeCompare(b.entry.relPath)
          );
        });
        group.forEach((item, idx) => {
          item.entry.episode = idx + 1;
          entries.push(item.entry);
        });
      }
      continue;
    }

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
        mediaType: "series",
        season: parsed.season,
        episode: parsed.episode,
        title: nfoTitle ?? titleFromFilename(path),
        sizeBytes: info.size,
        durationMs: measured.durationMs,
        artwork: await artworkFor(root, parsed.show),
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
  await atomicWriteJson(statePaths(stateDir).indexFile, index, 2);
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
