/**
 * `ferry-agent maintain` — the whole pipeline.
 *
 *   inventory (all I/O)  ->  claude -p (judgment)  ->  validate (hard rules)
 *   ->  execute (all I/O)  ->  re-scan and register
 *
 * Any validation violation aborts before a single file is touched. There is no
 * approval step because approval is not what makes this safe.
 */
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  validatePlan,
  type Inventory,
  type MaintenanceMode,
  type Plan,
  type PlanViolation,
  type PlannedTarget,
} from "@ferry/shared";
import type { AgentConfig } from "../config.ts";
import { clientFor, toCatalogInput } from "../scan.ts";
import { buildIndex, saveIndex } from "../library.ts";
import type { Logger } from "../log.ts";
import { formatRunId, RUN_ID_PATTERN, runPaths, statePaths, type RunPaths } from "../paths.ts";
import { seasonKey, syncArtwork } from "../artwork-sync.ts";
import { requestPlan } from "./claude.ts";
import { executePlan, type ExecuteResult, type TmdbEpisodeMetadata } from "./execute.ts";
import { buildInventory, locateShow, writeInventory } from "./inventory.ts";
import { TmdbClient, buildTmdbContext, type TmdbContext } from "./tmdb.ts";

export interface MaintainOptions {
  config: AgentConfig;
  log: Logger;
  showName: string;
  downloadsDir?: string;
  rules?: string;
  mode?: MaintenanceMode;
  now?: Date;
  /** Test hooks: 1-second test videos have no usable frames. */
  extractFrames?: boolean;
  renderArtwork?: boolean;
  register?: boolean;
}

export type MaintainResult =
  | { status: "completed"; runId: string; run: RunPaths; plan: Plan; result: ExecuteResult }
  | { status: "aborted"; runId: string; run: RunPaths; violations: PlanViolation[] }
  | { status: "nothing-to-do"; runId: string; run: RunPaths };

export async function maintain(options: MaintainOptions): Promise<MaintainResult> {
  const { config, log } = options;
  const runId = formatRunId(options.now ?? new Date());
  const run = runPaths(config.stateDir, runId);

  await mkdir(run.dir, { recursive: true });
  await mkdir(run.scratch, { recursive: true });

  log.section(`maintain ${runId}`);
  log.info(`run directory: ${run.dir}`);
  log.info(`scratch:       ${run.scratch}`);

  // --- TMDB context, before the inventory so it can be embedded -----------
  const location = await locateShow(config, options.showName);
  const mode: MaintenanceMode = options.mode ?? location.settings.source;
  let tmdbContext: TmdbContext | undefined;
  if (mode === "tmdb") {
    const client = new TmdbClient(config.tmdbApiKey);
    tmdbContext = await buildTmdbContext(client, options.showName, location.settings.tmdbId);
    log.info(
      `TMDB context: ${tmdbContext.results.length} search result(s)` +
        (tmdbContext.show ? `, matched "${tmdbContext.show.name}" (${tmdbContext.show.id})` : ", no show matched"),
    );
  }

  // --- 1. inventory -------------------------------------------------------
  const inventory = await buildInventory({
    config,
    log,
    run,
    showName: options.showName,
    ...(options.downloadsDir ? { downloadsDir: options.downloadsDir } : {}),
    ...(options.rules ? { rules: options.rules } : {}),
    mode,
    ...(options.extractFrames !== undefined ? { extractFrames: options.extractFrames } : {}),
    ...(tmdbContext ? { tmdbContext } : {}),
  });
  await writeInventory(run, inventory);

  if (inventory.files.length === 0) {
    log.info("no video files in the downloads folder; nothing to do");
    await finishRun(config, run, log);
    return { status: "nothing-to-do", runId, run };
  }

  // --- 2. claude, 3. validate (one retry) ---------------------------------
  let violations: PlanViolation[] = [];
  let validated: { plan: Plan; targets: PlannedTarget[] } | null = null;

  for (let attempt = 1; attempt <= 2; attempt++) {
    const { value, raw } = await requestPlan({
      config,
      log,
      run,
      inventory,
      ...(violations.length > 0 ? { retryErrors: violations } : {}),
    });
    await writeFile(run.plan, `${JSON.stringify(value, null, 2)}\n`);
    await writeFile(join(run.dir, `claude-response-${attempt}.json`), raw);

    const result = validatePlan(value, inventory);
    if (result.ok) {
      validated = { plan: result.plan, targets: result.targets };
      log.info(`plan validated on attempt ${attempt}: ${result.targets.length} episode(s) to file`);
      break;
    }

    violations = result.violations;
    log.warn(`plan rejected on attempt ${attempt} with ${violations.length} violation(s):`);
    for (const v of violations) log.warn(`  ${v.rule}${v.path ? ` [${v.path}]` : ""}: ${v.detail}`);
    if (attempt === 2) {
      log.error("second plan also failed validation — aborting. Nothing on disk was changed.");
      await finishRun(config, run, log);
      return { status: "aborted", runId, run, violations };
    }
    log.info("retrying once with the violations appended to the prompt");
  }

  const { plan, targets } = validated!;
  logPlanSummary(log, plan, inventory);

  // --- 4. execute ---------------------------------------------------------
  const tmdbPieces = tmdbContext ? buildTmdbMetadata(tmdbContext, targets) : null;

  const result = await executePlan({
    config,
    log,
    run,
    inventory,
    plan,
    targets,
    ...(options.renderArtwork !== undefined ? { renderArtwork: options.renderArtwork } : {}),
    ...(tmdbPieces
      ? {
          tmdbByEpisodeId: tmdbPieces.byEpisodeId,
          seasonOverrides: tmdbPieces.seasonOverrides,
          externalArtwork: makeTmdbArtworkProvider(config, tmdbContext!, log),
          episodeStill: makeTmdbStillProvider(config, tmdbPieces.stillByEpisodeId, log),
        }
      : {}),
  });

  // --- 5. re-scan, push artwork, register ---------------------------------
  if (options.register ?? true) {
    const { index } = await buildIndex(config, { probe: true });
    await saveIndex(config.stateDir, index);
    const client = clientFor(config);
    const filedIds = new Set(result.filed.map((f) => f.episodeId));
    const filed = index.entries.filter((e) => filedIds.has(e.episodeId));

    // This run just rendered the season's poster and thumb, so push them before the
    // catalog rows that reference them. Only the seasons this run touched are
    // considered; an untouched season's artwork is already up there.
    const artwork = await syncArtwork(config, log, filed, client);

    const registered = await client.registerEpisodes(
      filed.map((entry) => toCatalogInput(entry, artwork.refs.get(seasonKey(entry)) ?? {})),
    );
    log.info(
      `registered ${registered.upserted} new episode(s) with the server; ` +
        `uploaded ${artwork.uploaded} artwork blob(s)`,
    );
  }

  await finishRun(config, run, log);
  return { status: "completed", runId, run, plan, result };
}

function logPlanSummary(log: Logger, plan: Plan, inventory: Inventory): void {
  log.section("plan");
  for (const ep of plan.episodes) {
    log.info(`S${ep.season}E${ep.episode} "${ep.title}" <- ${ep.sourcePath}`);
  }
  for (const sk of plan.skipped) {
    const size = sk.sizeBytes !== undefined ? ` (${sk.sizeBytes} bytes)` : "";
    const dupe = sk.duplicateOf ? `; selected copy: ${sk.duplicateOf}` : "";
    log.warn(`skipped [${sk.reason}] ${sk.path}${size}: ${sk.detail}${dupe}`);
  }
  for (const season of plan.seasons) {
    log.info(
      `season ${season.season} "${season.seasonTitle}": poster=${season.posterFrame || "(none)"}, thumb=${season.thumbFrame || "(none)"}`,
    );
  }
  for (const warning of plan.warnings) log.warn(`claude warning: ${warning}`);
  log.info(`${inventory.files.length} file(s) in, ${plan.episodes.length} filed, ${plan.skipped.length} reported`);
}

// ---------------------------------------------------------------------------
// TMDB metadata plumbing
// ---------------------------------------------------------------------------

function buildTmdbMetadata(context: TmdbContext, targets: PlannedTarget[]) {
  const byEpisodeId = new Map<string, TmdbEpisodeMetadata>();
  const stillByEpisodeId = new Map<string, string>();
  const seasonOverrides = new Map<number, { title?: string; description?: string }>();

  for (const season of context.seasons ?? []) {
    seasonOverrides.set(season.seasonNumber, {
      ...(season.name ? { title: season.name } : {}),
      ...(season.overview ? { description: season.overview } : {}),
    });
  }

  for (const target of targets) {
    const season = (context.seasons ?? []).find((s) => s.seasonNumber === target.season);
    const episode = season?.episodes.find((e) => e.episodeNumber === target.episode);
    if (!episode) continue;
    byEpisodeId.set(target.episodeId, {
      ...(episode.overview ? { overview: episode.overview } : {}),
      ...(episode.airDate ? { airedDate: episode.airDate } : {}),
      tmdbEpisodeId: episode.id,
    });
    if (episode.stillPath) stillByEpisodeId.set(target.episodeId, episode.stillPath);
  }

  return { byEpisodeId, stillByEpisodeId, seasonOverrides };
}

function makeTmdbArtworkProvider(config: AgentConfig, context: TmdbContext, log: Logger) {
  return async (season: number, dir: string) => {
    const written: string[] = [];
    const warnings: string[] = [];
    const posterPath = (context.seasons ?? []).find((s) => s.seasonNumber === season)?.posterPath;
    if (!posterPath) return { written, warnings };

    const client = new TmdbClient(config.tmdbApiKey);
    const poster = join(dir, "poster.jpg");
    const folder = join(dir, "folder.jpg");
    try {
      await client.downloadImage(posterPath, poster);
      written.push(poster);
      await Bun.write(folder, Bun.file(poster));
      written.push(folder);
    } catch (e) {
      warnings.push(`TMDB poster download failed, falling back to a rendered frame: ${(e as Error).message}`);
      log.warn(`TMDB poster download failed for season ${season}`);
    }
    return { written, warnings };
  };
}

function makeTmdbStillProvider(config: AgentConfig, stills: Map<string, string>, log: Logger) {
  return async (episodeId: string, videoPath: string) => {
    const stillPath = stills.get(episodeId);
    if (!stillPath) return null;
    const out = videoPath.replace(/\.[^./\\]+$/, "-thumb.jpg");
    try {
      await new TmdbClient(config.tmdbApiKey).downloadImage(stillPath, out);
      return out;
    } catch (e) {
      log.warn(`TMDB still download failed for ${episodeId}: ${(e as Error).message}`);
      return null;
    }
  };
}

// ---------------------------------------------------------------------------
// Housekeeping
// ---------------------------------------------------------------------------

/** Write the run transcript, drop the scratch frames, and prune old runs. */
async function finishRun(config: AgentConfig, run: RunPaths, log: Logger): Promise<void> {
  await writeFile(run.log, log.transcript());
  await rm(run.scratch, { recursive: true, force: true });
  await pruneRuns(config, log);
  await writeFile(run.log, log.transcript());
}

export async function pruneRuns(config: AgentConfig, log: Logger): Promise<string[]> {
  const { runsDir } = statePaths(config.stateDir);
  let entries;
  try {
    entries = await readdir(runsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const runIds = entries
    .filter((e) => e.isDirectory() && RUN_ID_PATTERN.test(e.name))
    .map((e) => e.name)
    .sort();

  const excess = runIds.slice(0, Math.max(0, runIds.length - config.keepRuns));
  for (const runId of excess) {
    await rm(join(runsDir, runId), { recursive: true, force: true });
    log.info(`pruned old run ${runId} (keepRuns=${config.keepRuns})`);
  }
  return excess;
}
