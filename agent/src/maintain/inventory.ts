/**
 * Step 1 of maintenance: measure everything, guess nothing.
 *
 * Every field in the inventory is something the agent read off the disk — ffprobe
 * output, a computed CRC32, a content hash, an extracted frame. Claude gets judgment
 * over this data and no way to acquire more of it.
 */
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import {
  episodeIdOfFile,
  stripReleaseClutter,
  type Inventory,
  type InventoryFile,
  type MaintenanceMode,
} from "@ferry/shared";
import type { AgentConfig } from "../config.js";
import { crc32OfFile, crcFromFilename } from "../crc32.js";
import { extractFrames, probeVideo } from "../ffprobe.js";
import {
  decodeXml,
  listSeasons,
  readShowSettings,
  walkFiles,
  walkVideos,
  type ShowSettings,
} from "../library.js";
import type { Logger } from "../log.js";
import type { RunPaths } from "../paths.js";
import { readFile } from "node:fs/promises";

const toPosix = (p: string) => p.replace(/\\/g, "/");

/**
 * The arc/show name a filename actually claims, with release clutter and the trailing
 * episode number removed.
 *
 * This is what makes the substring rule enforceable without a hand-maintained arc
 * list: "Post-Enies Lobby 01" contributes "Post-Enies Lobby", so a plan that claims
 * "Enies Lobby" for that file is provably naming less than the file does.
 */
export function deriveNameFromFilename(fileName: string): string | null {
  const cleaned = stripReleaseClutter(fileName)
    // trailing episode number, with or without a separator: "... 01", "... - 01", "... E01"
    .replace(/[\s_-]+(?:[Ee][Pp]?)?\d{1,4}$/, "")
    .replace(/[\s_-]+$/, "")
    .trim();
  return cleaned.length >= 3 && /[A-Za-z]/.test(cleaned) ? cleaned : null;
}

async function seasonNfoTitles(showDir: string): Promise<string[]> {
  const titles: string[] = [];
  for (const file of await walkFiles(showDir)) {
    if (!file.endsWith("/season.nfo")) continue;
    try {
      const text = await readFile(file, "utf8");
      const match = /<title>([\s\S]*?)<\/title>/i.exec(text);
      if (match) titles.push(decodeXml(match[1]!.trim()));
    } catch {
      // An unreadable season.nfo only costs us one known name.
    }
  }
  return titles;
}

export interface ShowLocation {
  libraryRoot: string;
  showDir: string;
  exists: boolean;
  settings: ShowSettings;
  existingSeasons: number[];
}

/** Find a show across the configured library roots; default to the first root. */
export async function locateShow(config: AgentConfig, showName: string): Promise<ShowLocation> {
  for (const root of config.libraryRoots) {
    const showDir = join(root, showName);
    try {
      const info = await stat(showDir);
      if (info.isDirectory()) {
        return {
          libraryRoot: toPosix(resolve(root)),
          showDir: toPosix(resolve(showDir)),
          exists: true,
          settings: (await readShowSettings(showDir)) ?? { source: "local" },
          existingSeasons: await listSeasons(showDir),
        };
      }
    } catch {
      // Not in this root; try the next.
    }
  }
  const root = config.libraryRoots[0]!;
  return {
    libraryRoot: toPosix(resolve(root)),
    showDir: toPosix(resolve(join(root, showName))),
    exists: false,
    settings: { source: "local" },
    existingSeasons: [],
  };
}

export interface BuildInventoryOptions {
  config: AgentConfig;
  log: Logger;
  run: RunPaths;
  showName: string;
  /** Defaults to config.downloadsRoot. */
  downloadsDir?: string;
  rules?: string;
  /** Overrides show.json, for a one-off run. */
  mode?: MaintenanceMode;
  /** Skip frame extraction (used by tests with 1-second videos). */
  extractFrames?: boolean;
  tmdbContext?: unknown;
  onePaceCatalog?: unknown;
}

export async function buildInventory(options: BuildInventoryOptions): Promise<Inventory> {
  const { config, log, run, showName } = options;
  const downloadsRoot = toPosix(resolve(options.downloadsDir ?? config.downloadsRoot));
  const location = await locateShow(config, showName);
  const mode: MaintenanceMode = options.mode ?? location.settings.source;

  log.section("inventory");
  log.info(`show: ${showName} (${mode}${location.settings.tmdbId ? `, tmdbId ${location.settings.tmdbId}` : ""})`);
  log.info(`library root: ${location.libraryRoot}${location.exists ? "" : " (show folder does not exist yet)"}`);
  log.info(`downloads: ${downloadsRoot}`);
  log.info(`existing seasons: ${location.existingSeasons.length > 0 ? location.existingSeasons.join(", ") : "none"}`);

  const videos = await walkVideos(downloadsRoot);
  log.info(`found ${videos.length} video file(s)`);

  const files: InventoryFile[] = [];
  const framesRoot = join(run.scratch, "frames");

  for (const path of videos) {
    const info = await stat(path);
    const relPath = toPosix(relative(downloadsRoot, path));
    const fileName = toPosix(path).split("/").pop()!;

    const probe = await probeVideo(config.ffprobePath, path);
    const episodeId = await episodeIdOfFile(path);
    const fromFilename = crcFromFilename(fileName);
    const computed = await crc32OfFile(path);

    let frames: string[] = [];
    if ((options.extractFrames ?? true) && probe.ok) {
      const dir = join(framesRoot, episodeId);
      const written = await extractFrames(config.ffmpegPath, path, probe.durationMs, dir);
      frames = written.map((f) => toPosix(relative(run.scratch, f)));
    }

    files.push({
      path: toPosix(path),
      relPath,
      sizeBytes: info.size,
      episodeId,
      probe,
      crc: {
        fromFilename,
        computed,
        match: fromFilename === null ? null : fromFilename === computed,
      },
      frames,
      duplicateOf: [],
    });

    const crcNote =
      fromFilename === null ? "no CRC in filename" : fromFilename === computed ? "CRC ok" : `CRC MISMATCH (${fromFilename} vs ${computed})`;
    log.info(`${relPath}: ${probe.ok ? `${probe.durationMs} ms` : `PROBE FAILED (${probe.error})`}, ${crcNote}, ${frames.length} frame(s)`);
  }

  // Duplicate detection is deterministic and happens before Claude sees anything, so
  // "pick a source when duplicates exist" is a judgment call over known facts.
  const byId = new Map<string, InventoryFile[]>();
  for (const file of files) {
    const list = byId.get(file.episodeId) ?? [];
    list.push(file);
    byId.set(file.episodeId, list);
  }
  for (const group of byId.values()) {
    if (group.length < 2) continue;
    for (const file of group) {
      file.duplicateOf = group.filter((f) => f !== file).map((f) => f.path);
    }
    log.warn(`duplicate content: ${group.map((f) => `${f.relPath} (${f.sizeBytes} bytes)`).join(" | ")}`);
  }

  const knownNames = new Set<string>([showName]);
  for (const root of config.libraryRoots) {
    for (const dir of await listShowDirs(root)) knownNames.add(dir);
  }
  if (location.exists) for (const title of await seasonNfoTitles(location.showDir)) knownNames.add(title);
  for (const file of files) {
    const derived = deriveNameFromFilename(toPosix(file.path).split("/").pop()!);
    if (derived) knownNames.add(derived);
  }

  const existingRelPaths = location.exists
    ? (await walkFiles(location.showDir)).map((f) => toPosix(relative(location.libraryRoot, f)))
    : [];

  const inventory: Inventory = {
    runId: run.runId,
    mode,
    show: {
      name: showName,
      source: mode,
      ...(location.settings.tmdbId ? { tmdbId: location.settings.tmdbId } : {}),
      existingSeasons: location.existingSeasons,
    },
    ...(options.rules ? { rules: options.rules } : {}),
    knownNames: [...knownNames].sort(),
    downloadsRoot,
    libraryRoot: location.libraryRoot,
    existingRelPaths,
    files,
    ...(options.tmdbContext !== undefined ? { tmdb: options.tmdbContext } : {}),
    ...(options.onePaceCatalog !== undefined ? { onePace: options.onePaceCatalog } : {}),
  };

  log.info(`known names: ${inventory.knownNames.join(", ")}`);
  return inventory;
}

async function listShowDirs(root: string): Promise<string[]> {
  const { readdir } = await import("node:fs/promises");
  try {
    const entries = await readdir(root, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

/** The inventory goes to the run directory (the record) and to scratch (what Claude reads). */
export async function writeInventory(run: RunPaths, inventory: Inventory): Promise<string> {
  await mkdir(run.dir, { recursive: true });
  await mkdir(run.scratch, { recursive: true });
  const text = `${JSON.stringify(inventory, null, 2)}\n`;
  await writeFile(run.inventory, text);
  const scratchCopy = join(run.scratch, "inventory.json");
  await writeFile(scratchCopy, text);
  return scratchCopy;
}
