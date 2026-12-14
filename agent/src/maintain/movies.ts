/**
 * `ferry-agent maintain --movie` — Claude-assisted movie filing pipeline.
 *
 *   inventory (all I/O)  ->  claude -p --tools Read (judgment)  ->  validateMoviePlan (hard rules)
 *   ->  execute (hash-verified move of video + matching subtitles, cleanup torrent leftovers)
 *   ->  re-scan and register
 *
 * Mirrors the series maintenance pipeline's safety boundary: any validation violation
 * aborts before a single file on disk is moved or deleted, and every move is recorded
 * in an undo manifest so `ferry-agent undo <run-id>` can reverse it.
 */
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import {
  MOVIE_PLAN_JSON_SCHEMA,
  SUBTITLE_EXTENSIONS,
  episodeIdOfFile,
  extOf,
  sanitizeForFilename,
  validateMoviePlan,
  type MovieInventory,
  type MovieInventoryFile,
  type MovieInventorySubtitle,
  type MoviePlan,
  type PlanViolation,
  type PlannedMovieTarget,
} from "@ferry/shared";
import { artworkKey, syncArtwork } from "../artwork-sync.js";
import type { AgentConfig } from "../config.js";
import { crc32OfFile, crcFromFilename } from "../crc32.js";
import { probeVideo, run } from "../ffprobe.js";
import { exists, toPosix } from "../fs-utils.js";
import { buildIndex, isMovieRootPath, saveIndex, walkFiles, walkVideos } from "../library.js";
import type { Logger } from "../log.js";
import { formatRunId, runPaths, type RunPaths } from "../paths.js";
import { clientFor, toCatalogInput } from "../scan.js";
import { claudeSupportsJsonSchema, extractPlan, templatesDir } from "./claude.js";
import { moveNeverOverwrite, RunAbort, type UndoManifest } from "./execute.js";
import { pruneRuns } from "./index.js";
import { fetchOfficialMoviePoster, type FetchedPoster } from "./movie-poster.js";

const SUBTITLE_EXT_SET = new Set<string>(SUBTITLE_EXTENSIONS);
const CLEANABLE_SKIP_REASONS = new Set<string>(["sample", "duplicate_unselected"]);

/** Resolve the target movie library root from agent config. */
export function locateMovieRoot(config: AgentConfig): string {
  const explicit = config.movieRoots?.[0];
  if (explicit) return toPosix(resolve(explicit));
  const named = config.libraryRoots.find((r) => isMovieRootPath(r));
  if (named) return toPosix(resolve(named));
  throw new Error(
    "no movie library root configured (add a `movies` folder to `libraryRoots` or set `movieRoots` in agent.json)",
  );
}

export function isSubtitle(path: string): boolean {
  return SUBTITLE_EXT_SET.has(extOf(path));
}

export interface BuildMovieInventoryOptions {
  config: AgentConfig;
  log: Logger;
  run: RunPaths;
  downloadsDir?: string;
  franchise?: string;
  rules?: string;
}

export async function buildMovieInventory(options: BuildMovieInventoryOptions): Promise<MovieInventory> {
  const { config, log, run } = options;
  const downloadsRoot = toPosix(resolve(options.downloadsDir ?? config.downloadsRoot));
  const movieRoot = locateMovieRoot(config);

  log.section("inventory (movies)");
  log.info(`movie root: ${movieRoot}`);
  log.info(`downloads:  ${downloadsRoot}`);
  if (options.franchise) log.info(`franchise:  ${options.franchise}`);

  const allDownloadFiles = await walkFiles(downloadsRoot);
  const videos = (await walkVideos(downloadsRoot));
  const subtitlePaths = allDownloadFiles.filter(isSubtitle);
  log.info(`found ${videos.length} video file(s), ${subtitlePaths.length} subtitle file(s)`);

  const files: MovieInventoryFile[] = [];
  for (const path of videos) {
    const info = await stat(path);
    const relPath = toPosix(relative(downloadsRoot, path));
    const fileName = toPosix(path).split("/").pop()!;

    const probe = await probeVideo(config.ffprobePath, path);
    const episodeId = await episodeIdOfFile(path);
    const fromFilename = crcFromFilename(fileName);
    const computed = await crc32OfFile(path);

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
      duplicateOf: [],
    });

    const crcNote =
      fromFilename === null
        ? "no CRC in filename"
        : fromFilename === computed
          ? "CRC ok"
          : `CRC MISMATCH (${fromFilename} vs ${computed})`;
    log.info(
      `${relPath}: ${probe.ok ? `${probe.durationMs} ms` : `PROBE FAILED (${probe.error})`}, ${crcNote}`,
    );
  }

  // Deterministic duplicate detection before Claude sees anything.
  const byId = new Map<string, MovieInventoryFile[]>();
  for (const file of files) {
    const list = byId.get(file.episodeId) ?? [];
    list.push(file);
    byId.set(file.episodeId, list);
  }
  for (const group of byId.values()) {
    if (group.length < 2) continue;
    for (const file of group) {
      file.duplicateOf = group.filter((other) => other.path !== file.path).map((other) => other.path);
    }
  }

  const subtitles: MovieInventorySubtitle[] = [];
  for (const path of subtitlePaths) {
    const info = await stat(path);
    subtitles.push({
      path: toPosix(path),
      relPath: toPosix(relative(downloadsRoot, path)),
      sizeBytes: info.size,
      ext: extOf(path),
    });
  }

  const existingFiles = await walkFiles(movieRoot);
  const existingRelPaths = existingFiles.map((f) => toPosix(relative(movieRoot, f)));

  let existingFranchises: string[] = [];
  try {
    existingFranchises = (await readdir(movieRoot, { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch {
    // Movie root may not exist yet.
  }

  return {
    runId: run.runId,
    ...(options.franchise ? { franchise: sanitizeForFilename(options.franchise) } : {}),
    ...(options.rules ? { rules: options.rules } : {}),
    downloadsRoot,
    movieRoot,
    existingRelPaths,
    existingFranchises,
    files,
    subtitles,
  };
}

export async function buildMoviePrompt(
  inventory: MovieInventory,
  opts: { retryErrors?: PlanViolation[]; includeSchema: boolean; dir?: string },
): Promise<string> {
  const template = await readFile(join(opts.dir ?? templatesDir(), "movie.md"), "utf8");
  const substitutions: Record<string, string> = {
    RUN_ID: inventory.runId,
    FRANCHISE: inventory.franchise ?? "(none — standalone unless rules specify otherwise)",
    EXISTING_FRANCHISES:
      inventory.existingFranchises.length > 0 ? inventory.existingFranchises.join(", ") : "none",
    FILE_COUNT: String(inventory.files.length),
    SUBTITLE_COUNT: String(inventory.subtitles.length),
    RULES: inventory.rules ?? "(no extra rules for this run)",
  };

  const filled = template.replace(/\{\{(\w+)\}\}/g, (match, key: string) => substitutions[key] ?? match);
  const parts = [filled];

  if (opts.includeSchema) {
    parts.push(
      [
        "## Output format",
        "",
        "Reply with exactly one fenced JSON block and no other text. It must validate",
        "against this JSON Schema:",
        "",
        "```json",
        JSON.stringify(MOVIE_PLAN_JSON_SCHEMA, null, 2),
        "```",
      ].join("\n"),
    );
  }

  if (opts.retryErrors && opts.retryErrors.length > 0) {
    parts.push(
      [
        "## Your previous plan was rejected",
        "",
        "The validator found these violations. Nothing was changed on disk. Fix every one",
        "of them and return a complete plan again — do not return a patch:",
        "",
        ...opts.retryErrors.map((v) => `- **${v.rule}**${v.path ? ` (${v.path})` : ""}: ${v.detail}`),
      ].join("\n"),
    );
  }

  return parts.join("\n\n");
}

export async function requestMoviePlan(req: {
  config: AgentConfig;
  log: Logger;
  run: RunPaths;
  inventory: MovieInventory;
  retryErrors?: PlanViolation[];
}): Promise<{ value: unknown; raw: string }> {
  const { config, log, inventory } = req;
  const supportsSchema = await claudeSupportsJsonSchema(config.claudePath);
  const prompt = await buildMoviePrompt(inventory, {
    includeSchema: !supportsSchema,
    ...(req.retryErrors ? { retryErrors: req.retryErrors } : {}),
  });

  const args = [
    config.claudePath,
    "-p",
    prompt,
    "--output-format",
    "json",
    // Read is the only tool. Claude physically cannot move, delete or write a file.
    "--tools",
    "Read",
    "--permission-mode",
    "dontAsk",
    "--add-dir",
    req.run.scratch,
  ];
  if (supportsSchema) args.push("--json-schema", JSON.stringify(MOVIE_PLAN_JSON_SCHEMA));

  log.info(
    `calling claude (${supportsSchema ? "--json-schema" : "fenced-JSON fallback"}), ` +
      `cwd=${req.run.scratch}, tools=Read, prompt=${prompt.length} chars`,
  );

  const result = await run(args, { cwd: req.run.scratch, timeoutMs: 15 * 60_000 });
  if (result.code !== 0) {
    throw new Error(
      `claude exited ${result.code}: ${(result.stderr || result.stdout).trim().slice(0, 500)}`,
    );
  }

  const { value, via } = extractPlan(result.stdout);
  log.info(`claude returned a movie plan via ${via}`);
  return { value, raw: result.stdout };
}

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
 * Top-level subdirectory name inside `downloadsRoot` for `relPath`, or null if the file
 * sits directly in `downloadsRoot` (single-file torrent).
 */
function topLevelSubdir(relPath: string): string | null {
  const parts = relPath.split("/").filter((p) => p.length > 0);
  return parts.length >= 2 ? parts[0]! : null;
}

export interface MovieExecuteResult {
  manifest: UndoManifest;
  filed: { episodeId: string; relPath: string; title: string; subtitles: string[]; posterRelPath?: string }[];
  cleanedDirs: string[];
  warnings: string[];
}

export type PosterFetcher = (title: string, year: number | null) => Promise<FetchedPoster | null>;

export async function executeMoviePlan(options: {
  log: Logger;
  run: RunPaths;
  inventory: MovieInventory;
  plan: MoviePlan;
  targets: PlannedMovieTarget[];
  cleanLeftovers?: boolean;
  /** Optional official poster fetcher. Omitting disables poster fetching. */
  posterFetcher?: PosterFetcher;
}): Promise<MovieExecuteResult> {
  const { log, run, inventory, plan, targets } = options;
  const movieRoot = resolve(inventory.movieRoot);
  const downloadsRoot = resolve(inventory.downloadsRoot);

  const manifest: UndoManifest = {
    runId: run.runId,
    startedAt: Date.now(),
    finishedAt: null,
    libraryRoot: toPosix(movieRoot),
    moves: [],
    created: [],
    createdDirs: [],
  };

  const flush = async () => {
    await mkdir(run.dir, { recursive: true });
    await writeFile(run.undo, `${JSON.stringify(manifest, null, 2)}\n`);
  };

  await flush();

  log.section("execute (movies)");
  const filed: MovieExecuteResult["filed"] = [];
  const cleanedDirs: string[] = [];
  const warnings: string[] = [];

  try {
    for (const target of targets) {
      const to = join(movieRoot, target.relPath);
      await mkdirTracked(dirname(to), manifest);

      const sourceInfo = await stat(target.sourcePath).catch(() => null);
      if (!sourceInfo) {
        throw new RunAbort(`chosen source disappeared before it could be moved: ${target.sourcePath}`);
      }

      await moveNeverOverwrite(target.sourcePath, to, target.episodeId);
      manifest.moves.push({ from: toPosix(resolve(target.sourcePath)), to: toPosix(resolve(to)) });
      await flush();
      log.info(`moved ${target.sourcePath} -> ${target.relPath}`);

      const movedSubs: string[] = [];
      for (const sub of target.subtitles) {
        const subTo = join(movieRoot, sub.relPath);
        await mkdirTracked(dirname(subTo), manifest);
        const subInfo = await stat(sub.sourcePath).catch(() => null);
        if (!subInfo) {
          warnings.push(`subtitle disappeared before move: ${sub.sourcePath}`);
          log.warn(`subtitle disappeared before move: ${sub.sourcePath}`);
          continue;
        }
        const subId = await episodeIdOfFile(sub.sourcePath);
        await moveNeverOverwrite(sub.sourcePath, subTo, subId);
        manifest.moves.push({ from: toPosix(resolve(sub.sourcePath)), to: toPosix(resolve(subTo)) });
        await flush();
        movedSubs.push(sub.relPath);
        log.info(`moved subtitle ${sub.sourcePath} -> ${sub.relPath}`);
      }

      let posterRelPath: string | undefined;
      if (options.posterFetcher) {
        const posterRel = `${target.relPath.replace(/\.[^./]+$/, "")}-poster.jpg`;
        const posterAbs = join(movieRoot, posterRel);
        if (await exists(posterAbs)) {
          log.info(`keeping existing poster ${posterRel}`);
        } else {
          try {
            const fetched = await options.posterFetcher(target.title, target.year);
            if (fetched) {
              await writeFile(posterAbs, fetched.bytes);
              manifest.created.push(toPosix(resolve(posterAbs)));
              await flush();
              posterRelPath = posterRel;
              log.info(
                `saved official poster (${fetched.source}, ${Math.round(fetched.bytes.byteLength / 1024)} KiB) -> ${posterRel}`,
              );
            } else {
              log.warn(`no official poster found for "${target.title}"${target.year ? ` (${target.year})` : ""}`);
            }
          } catch (e) {
            const msg = `could not fetch official poster for "${target.title}": ${(e as Error).message}`;
            warnings.push(msg);
            log.warn(msg);
          }
        }
      }

      filed.push({
        episodeId: target.episodeId,
        relPath: target.relPath,
        title: target.title,
        subtitles: movedSubs,
        ...(posterRelPath ? { posterRelPath } : {}),
      });
    }

    // --- leftover torrent folder cleanup ---------------------------------
    // Only remove a top-level subdirectory of downloadsRoot if:
    //   1. At least one movie was successfully filed from it in this run, AND
    //   2. Every video originally inside it was either filed or explicitly skipped
    //      as `sample` or `duplicate_unselected`.
    // Single-file torrents at downloadsRoot itself are already gone once moved, and
    // folders containing unfiled/corrupt/out-of-scope videos are never touched.
    if (options.cleanLeftovers ?? true) {
      const filedSourcePaths = new Set(targets.map((t) => toPosix(resolve(t.sourcePath))));
      const skipReasonByPath = new Map<string, string>();
      for (const sk of plan.skipped) {
        const invFile = inventory.files.find(
          (f) => f.path === sk.path.replace(/\\/g, "/") || f.relPath === sk.path.replace(/\\/g, "/"),
        );
        if (invFile) skipReasonByPath.set(toPosix(resolve(invFile.path)), sk.reason);
      }

      const candidateDirs = new Set<string>();
      for (const target of targets) {
        const invFile = inventory.files.find((f) => f.path === target.sourcePath);
        const sub = invFile ? topLevelSubdir(invFile.relPath) : null;
        if (sub) candidateDirs.add(sub);
      }

      for (const sub of [...candidateDirs].sort()) {
        const videosInDir = inventory.files.filter((f) => topLevelSubdir(f.relPath) === sub);
        const blocked = videosInDir.filter((f) => {
          const abs = toPosix(resolve(f.path));
          if (filedSourcePaths.has(abs)) return false;
          const reason = skipReasonByPath.get(abs);
          return !reason || !CLEANABLE_SKIP_REASONS.has(reason);
        });

        const dirAbs = resolve(downloadsRoot, sub);
        if (blocked.length > 0) {
          log.info(
            `keeping leftover folder ${sub}: ${blocked.length} unfiled video(s) remain inside`,
          );
          continue;
        }
        if (dirAbs === downloadsRoot || !dirAbs.startsWith(`${downloadsRoot}/`)) {
          continue;
        }
        if (await exists(dirAbs)) {
          await rm(dirAbs, { recursive: true, force: true });
          cleanedDirs.push(toPosix(dirAbs));
          log.info(`cleaned up leftover torrent folder: ${sub}`);
        }
      }
    }

    manifest.finishedAt = Date.now();
    await flush();
    return { manifest, filed, cleanedDirs, warnings };
  } catch (e) {
    await flush();
    throw e;
  }
}

export interface MaintainMoviesOptions {
  config: AgentConfig;
  log: Logger;
  downloadsDir?: string;
  franchise?: string;
  rules?: string;
  now?: Date;
  register?: boolean;
  cleanLeftovers?: boolean;
  /** Fetch official movie posters when not already present (default true). */
  fetchPosters?: boolean;
  /** Injectable poster fetcher for offline tests. */
  posterFetcher?: PosterFetcher;
}

export type MaintainMoviesResult =
  | { status: "completed"; runId: string; run: RunPaths; plan: MoviePlan; result: MovieExecuteResult }
  | { status: "aborted"; runId: string; run: RunPaths; violations: PlanViolation[] }
  | { status: "nothing-to-do"; runId: string; run: RunPaths };

export async function maintainMovies(options: MaintainMoviesOptions): Promise<MaintainMoviesResult> {
  const { config, log } = options;
  const runId = formatRunId(options.now ?? new Date());
  const run = runPaths(config.stateDir, runId);

  await mkdir(run.dir, { recursive: true });
  await mkdir(run.scratch, { recursive: true });

  log.section(`maintain movies ${runId}`);
  log.info(`run directory: ${run.dir}`);
  log.info(`scratch:       ${run.scratch}`);

  // --- 1. inventory -------------------------------------------------------
  const inventory = await buildMovieInventory({
    config,
    log,
    run,
    ...(options.downloadsDir ? { downloadsDir: options.downloadsDir } : {}),
    ...(options.franchise ? { franchise: options.franchise } : {}),
    ...(options.rules ? { rules: options.rules } : {}),
  });
  const invJson = `${JSON.stringify(inventory, null, 2)}\n`;
  await mkdir(run.scratch, { recursive: true });
  await writeFile(run.inventory, invJson);
  await writeFile(join(run.scratch, "inventory.json"), invJson);

  if (inventory.files.length === 0) {
    log.info("no video files in the downloads folder; nothing to do");
    await finishMovieRun(config, run, log);
    return { status: "nothing-to-do", runId, run };
  }

  // --- 2. claude, 3. validate (one retry) ---------------------------------
  let violations: PlanViolation[] = [];
  let validated: { plan: MoviePlan; targets: PlannedMovieTarget[] } | null = null;

  for (let attempt = 1; attempt <= 2; attempt++) {
    const { value, raw } = await requestMoviePlan({
      config,
      log,
      run,
      inventory,
      ...(violations.length > 0 ? { retryErrors: violations } : {}),
    });
    await writeFile(run.plan, `${JSON.stringify(value, null, 2)}\n`);
    await writeFile(join(run.dir, `claude-response-${attempt}.json`), raw);

    const result = validateMoviePlan(value, inventory);
    if (result.ok) {
      validated = { plan: result.plan, targets: result.targets };
      log.info(`movie plan validated on attempt ${attempt}: ${result.targets.length} movie(s) to file`);
      break;
    }

    violations = result.violations;
    log.warn(`movie plan rejected on attempt ${attempt} with ${violations.length} violation(s):`);
    for (const v of violations) log.warn(`  ${v.rule}${v.path ? ` [${v.path}]` : ""}: ${v.detail}`);
    if (attempt === 2) {
      log.error("second movie plan also failed validation — aborting. Nothing on disk was changed.");
      await finishMovieRun(config, run, log);
      return { status: "aborted", runId, run, violations };
    }
    log.info("retrying once with the violations appended to the prompt");
  }

  const { plan, targets } = validated!;
  logMoviePlanSummary(log, plan, inventory);

  // --- 4. execute ---------------------------------------------------------
  const posterFetcher: PosterFetcher | undefined =
    options.posterFetcher ??
    ((options.fetchPosters ?? true)
      ? (title, year) =>
          fetchOfficialMoviePoster({
            title,
            year,
            tmdbApiKey: config.tmdbApiKey,
          })
      : undefined);

  const result = await executeMoviePlan({
    log,
    run,
    inventory,
    plan,
    targets,
    cleanLeftovers: options.cleanLeftovers ?? true,
    ...(posterFetcher ? { posterFetcher } : {}),
  });

  // --- 5. re-scan, push artwork, register ---------------------------------
  if (options.register ?? true) {
    const { index } = await buildIndex(config, { probe: true });
    await saveIndex(config.stateDir, index);
    const client = clientFor(config);
    const filedIds = new Set(result.filed.map((f) => f.episodeId));
    const filed = index.entries.filter((e) => filedIds.has(e.episodeId));

    const artwork = await syncArtwork(config, log, filed, client);
    const registered = await client.registerEpisodes(
      filed.map((entry) => toCatalogInput(entry, artwork.refs.get(artworkKey(entry)) ?? {})),
    );
    log.info(
      `registered ${registered.upserted} new movie(s) with the server; ` +
        `uploaded ${artwork.uploaded} artwork blob(s)`,
    );
  }

  await finishMovieRun(config, run, log);
  return { status: "completed", runId, run, plan, result };
}

function logMoviePlanSummary(log: Logger, plan: MoviePlan, inventory: MovieInventory): void {
  log.section("plan (movies)");
  for (const m of plan.movies) {
    const year = m.year ? ` (${m.year})` : "";
    const franchise = m.franchise ? `[${m.franchise}] ` : "";
    const subs = m.subtitles.length > 0 ? ` + ${m.subtitles.length} subtitle(s)` : "";
    log.info(`${franchise}"${m.title}"${year} <- ${m.sourcePath}${subs}`);
  }
  for (const sk of plan.skipped) {
    const size = sk.sizeBytes !== undefined ? ` (${sk.sizeBytes} bytes)` : "";
    const dupe = sk.duplicateOf ? `; selected copy: ${sk.duplicateOf}` : "";
    log.warn(`skipped [${sk.reason}] ${sk.path}${size}: ${sk.detail}${dupe}`);
  }
  for (const warning of plan.warnings) log.warn(`claude warning: ${warning}`);
  log.info(`${inventory.files.length} video(s) in, ${plan.movies.length} filed, ${plan.skipped.length} skipped`);
}

async function finishMovieRun(config: AgentConfig, run: RunPaths, log: Logger): Promise<void> {
  await writeFile(run.log, log.transcript());
  await rm(run.scratch, { recursive: true, force: true });
  await pruneRuns(config, log);
  await writeFile(run.log, log.transcript());
}
