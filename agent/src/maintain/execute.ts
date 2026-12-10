/**
 * Step 4 of maintenance: do the I/O, and leave behind everything `undo` needs.
 *
 * The undo manifest is written before the first move and flushed after every one, so a
 * crash mid-run still leaves a usable manifest. Nothing here writes into the media tree
 * except final videos, NFOs and artwork.
 */
import { copyFile, mkdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import {
  SEASON_NFO_FILE,
  episodeIdOfFile,
  seasonDirTitleForMode,
  seasonRelDir,
  type Inventory,
  type Plan,
  type PlannedTarget,
} from "@ferry/shared";
import type { AgentConfig } from "../config.js";
import type { Logger } from "../log.js";
import type { RunPaths } from "../paths.js";
import { renderSeasonArtwork } from "./artwork.js";
import { episodeNfo, seasonNfo } from "./nfo.js";

const toPosix = (p: string) => p.replace(/\\/g, "/");

export interface UndoMove {
  from: string;
  to: string;
}

export interface UndoManifest {
  runId: string;
  startedAt: number;
  finishedAt: number | null;
  libraryRoot: string;
  /** In execution order. `undo` reverses this list. */
  moves: UndoMove[];
  /** Files this run created (NFOs, artwork). `undo` deletes exactly these. */
  created: string[];
  /** Directories this run created, deepest last. `undo` removes them if empty. */
  createdDirs: string[];
}

export class RunAbort extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunAbort";
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Create a directory, recording every level that did not already exist so undo can
 * remove them again.
 */
async function mkdirTracked(dir: string, manifest: UndoManifest): Promise<void> {
  const parts: string[] = [];
  let current = resolve(dir);
  while (!(await exists(current))) {
    parts.push(toPosix(current));
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  await mkdir(dir, { recursive: true });
  for (const created of parts.reverse()) {
    if (!manifest.createdDirs.includes(created)) manifest.createdDirs.push(created);
  }
}

/**
 * Move a file, never overwriting. `rename` first; across filesystems (downloads and
 * library are usually separate disks) copy, verify the content hash, then unlink.
 */
export async function moveNeverOverwrite(from: string, to: string, expectedId: string): Promise<void> {
  if (await exists(to)) throw new RunAbort(`refusing to overwrite ${to}`);
  try {
    await rename(from, to);
    return;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "EXDEV" && code !== "EPERM") throw e;
  }

  await copyFile(from, to);
  const copiedId = await episodeIdOfFile(to);
  if (copiedId !== expectedId) {
    // The copy is not the file we validated. Remove it and abort rather than leaving
    // two half-trusted copies behind.
    await rm(to, { force: true });
    throw new RunAbort(`cross-device copy of ${from} produced ${copiedId}, expected ${expectedId}`);
  }
  await unlink(from);
}

async function writeNeverOverwrite(path: string, contents: string, manifest: UndoManifest): Promise<void> {
  if (await exists(path)) throw new RunAbort(`refusing to overwrite ${path}`);
  await writeFile(path, contents);
  manifest.created.push(toPosix(resolve(path)));
}

export interface TmdbEpisodeMetadata {
  overview?: string;
  airedDate?: string;
  tmdbEpisodeId?: number;
}

export interface ExecuteOptions {
  config: AgentConfig;
  log: Logger;
  run: RunPaths;
  inventory: Inventory;
  plan: Plan;
  targets: PlannedTarget[];
  /** Per-episode TMDB metadata, keyed by episode ID. `tmdb` mode only. */
  tmdbByEpisodeId?: Map<string, TmdbEpisodeMetadata>;
  /** Season overrides (TMDB season name/overview), keyed by season number. */
  seasonOverrides?: Map<number, { title?: string; description?: string }>;
  /** Skip artwork rendering (tests with 1-second videos have no usable frames). */
  renderArtwork?: boolean;
  /**
   * Writes externally sourced artwork (TMDB season art) into a season folder and
   * returns what it wrote. Whatever it supplies is not re-rendered from frames.
   */
  externalArtwork?: (season: number, dir: string) => Promise<{ written: string[]; warnings: string[] }>;
  /**
   * Writes an episode still next to a filed video and returns its path, or null.
   * `tmdb` mode only.
   */
  episodeStill?: (episodeId: string, videoPath: string) => Promise<string | null>;
}

export interface ExecuteResult {
  manifest: UndoManifest;
  /** Library-relative paths of the videos that were filed. */
  filed: { episodeId: string; relPath: string; season: number; episode: number; title: string }[];
  warnings: string[];
}

export async function executePlan(options: ExecuteOptions): Promise<ExecuteResult> {
  const { config, log, run, inventory, plan, targets } = options;
  const libraryRoot = resolve(inventory.libraryRoot);

  const manifest: UndoManifest = {
    runId: run.runId,
    startedAt: Date.now(),
    finishedAt: null,
    libraryRoot: toPosix(libraryRoot),
    moves: [],
    created: [],
    createdDirs: [],
  };

  const flush = async () => {
    await mkdir(run.dir, { recursive: true });
    await writeFile(run.undo, `${JSON.stringify(manifest, null, 2)}\n`);
  };

  // Written before the first move: a crash mid-run must still leave undo something to
  // work with.
  await flush();

  log.section("execute");
  const filed: ExecuteResult["filed"] = [];
  const warnings: string[] = [];

  try {
    // --- videos ----------------------------------------------------------
    for (const target of targets) {
      const to = join(libraryRoot, target.relPath);
      await mkdirTracked(dirname(to), manifest);

      const sourceInfo = await stat(target.sourcePath).catch(() => null);
      if (!sourceInfo) {
        throw new RunAbort(`chosen source disappeared before it could be moved: ${target.sourcePath}`);
      }

      await moveNeverOverwrite(target.sourcePath, to, target.episodeId);
      manifest.moves.push({ from: toPosix(resolve(target.sourcePath)), to: toPosix(resolve(to)) });
      await flush();
      log.info(`moved ${target.sourcePath} -> ${target.relPath}`);

      const tmdb = options.tmdbByEpisodeId?.get(target.episodeId);
      await writeNeverOverwrite(
        join(libraryRoot, target.nfoRelPath),
        episodeNfo({
          title: target.title,
          showTitle: plan.show,
          season: target.season,
          episode: target.episode,
          ...(plan.mode === "tmdb" && tmdb ? tmdb : {}),
        }),
        manifest,
      );

      if (options.episodeStill) {
        const still = await options.episodeStill(target.episodeId, to);
        if (still) {
          manifest.created.push(toPosix(resolve(still)));
          log.info(`wrote ${relative(libraryRoot, still)}`);
          await flush();
        }
      }

      filed.push({
        episodeId: target.episodeId,
        relPath: toPosix(target.relPath),
        season: target.season,
        episode: target.episode,
        title: target.title,
      });
    }

    // --- season NFOs and artwork -----------------------------------------
    for (const season of plan.seasons) {
      // Same rule, same inputs as the validator's collision check: in local mode the
      // folder carries the arc name. The *plan's* seasonTitle is used, never the
      // per-season override, because the override only affects NFO contents and using
      // it here would make the executor write a path the validator never checked.
      const dir = join(
        libraryRoot,
        seasonRelDir(
          plan.show,
          season.season,
          seasonDirTitleForMode(plan.mode, season.seasonTitle),
        ),
      );
      await mkdirTracked(dir, manifest);

      const override = options.seasonOverrides?.get(season.season);
      await writeNeverOverwrite(
        join(dir, SEASON_NFO_FILE),
        seasonNfo({
          season: season.season,
          title: override?.title ?? season.seasonTitle,
          description: override?.description ?? season.seasonDescription,
        }),
        manifest,
      );

      const supplied = options.externalArtwork
        ? await options.externalArtwork(season.season, dir)
        : { written: [] as string[], warnings: [] as string[] };
      for (const file of supplied.written) {
        manifest.created.push(toPosix(resolve(file)));
        log.info(`wrote ${relative(libraryRoot, file)} (from TMDB)`);
      }
      for (const warning of supplied.warnings) {
        warnings.push(`season ${season.season}: ${warning}`);
        log.warn(`season ${season.season}: ${warning}`);
      }
      const suppliedNames = new Set(supplied.written.map((f) => toPosix(f).split("/").pop()));

      if (options.renderArtwork ?? false) {
        const artwork = await renderSeasonArtwork({
          skipPoster: suppliedNames.has("poster.jpg"),
          skipThumb: suppliedNames.has("thumb.jpg"),
          magickPath: config.magickPath,
          fontPath: config.fontPath,
          posterFrame: season.posterFrame.length > 0 ? join(run.scratch, season.posterFrame) : "",
          thumbFrame: season.thumbFrame.length > 0 ? join(run.scratch, season.thumbFrame) : "",
          seasonTitle: override?.title ?? season.seasonTitle,
          showName: plan.show,
          outDir: dir,
        });
        for (const file of artwork.written) {
          manifest.created.push(toPosix(resolve(file)));
          log.info(`wrote ${relative(libraryRoot, file)}`);
        }
        for (const warning of artwork.warnings) {
          warnings.push(`season ${season.season}: ${warning}`);
          log.warn(`season ${season.season}: ${warning}`);
        }
        await flush();
      }
    }

    // --- the record -------------------------------------------------------
    await writeFile(
      run.renames,
      ["original_path,new_path", ...manifest.moves.map((m) => `${csv(m.from)},${csv(m.to)}`)].join("\n") + "\n",
    );

    manifest.finishedAt = Date.now();
    await flush();
    return { manifest, filed, warnings };
  } catch (e) {
    // The manifest is already on disk and current: `ferry-agent undo <run-id>` can
    // reverse whatever did happen.
    manifest.finishedAt = Date.now();
    await flush();
    log.error(`execution failed after ${manifest.moves.length} move(s): ${(e as Error).message}`);
    log.error(`reverse what happened with: ferry-agent undo ${run.runId}`);
    throw e;
  }
}

function csv(value: string): string {
  return /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}
