/**
 * Reading the library: walking it, parsing its layout, and maintaining the episode-ID
 * index that `serve` and `cleanup` both need.
 *
 * The index is a cache, never an authority. Identity always comes from file content.
 */
import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { episodeIdOfFile, extOf, type ArtworkRefs, type MaintenanceMode } from "@ferry/shared";
import { VIDEO_EXTENSIONS, type AgentConfig } from "./config.ts";
import { probeVideo } from "./ffprobe.ts";
import { statePaths } from "./paths.ts";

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

export const SEASON_DIR_PATTERN = /^Season\s+(\d+)$/i;
const EPISODE_TAG_PATTERN = /\bS(\d{1,4})E(\d{1,4})\b/i;

export interface ParsedLibraryPath {
  show: string;
  season: number;
  episode: number | null;
}

/**
 * `<Show>/Season NN/<Show> - SxxExx - <title>.<ext>` -> its parts.
 *
 * Returns null for anything that does not sit in a `Season NN` folder — a stray file in
 * a show root is reported, never guessed at.
 */
export function parseLibraryPath(libraryRoot: string, file: string): ParsedLibraryPath | null {
  const rel = toPosix(relative(resolve(libraryRoot), resolve(file)));
  if (rel.startsWith("..")) return null;
  const parts = rel.split("/");
  if (parts.length < 3) return null;

  const show = parts[0]!;
  const seasonMatch = SEASON_DIR_PATTERN.exec(parts[1]!);
  if (!seasonMatch) return null;
  const season = Number(seasonMatch[1]);

  const tag = EPISODE_TAG_PATTERN.exec(parts[parts.length - 1]!);
  return { show, season, episode: tag ? Number(tag[2]) : null };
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

export async function listSeasons(showDir: string): Promise<number[]> {
  try {
    const entries = await readdir(showDir, { withFileTypes: true });
    return entries
      .filter((e) => e.isDirectory())
      .map((e) => SEASON_DIR_PATTERN.exec(e.name))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => Number(m[1]))
      .sort((a, b) => a - b);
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

async function artworkFor(libraryRoot: string, show: string, season: number): Promise<ArtworkRefs> {
  const dir = `${show}/Season ${String(season).padStart(2, "0")}`;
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
        artwork: await artworkFor(root, parsed.show, parsed.season),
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
