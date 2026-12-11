/**
 * `ferry-agent onepace next` — queue the next One Pace arc (season) that hasn't been
 * downloaded yet into qBittorrent, then remove the finished torrent(s) from qBittorrent
 * (keeping the files) and run `ferry-agent maintain --show "One Pace"`.
 *
 * Because `ferry-agent cleanup` deletes watched season folders from disk, "next" is
 * defined as the mainline arc immediately following the highest-indexed arc already
 * present on disk, in qBittorrent, or (best-effort) in the server catalog — rather than
 * backfilling earlier arcs that were already watched and cleaned up.
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWriteJson } from "./fs-utils.js";
import { parseSeasonDirName } from "@ferry/shared";
import type { AgentConfig } from "./config.js";
import type { Logger } from "./log.js";
import { maintain, type MaintainOptions, type MaintainResult } from "./maintain/index.js";
import {
  fetchOnePaceCatalog,
  findOnePaceArc,
  isOnePaceShow,
  selectArcTorrents,
  type OnePaceArc,
  type OnePaceCatalog,
  type SelectedArcTorrent,
} from "./maintain/onepace.js";
import { formatRunId, statePaths } from "./paths.js";
import { isTorrentComplete, QBittorrentClient, type QBittorrentTorrent } from "./qbittorrent.js";
import { clientFor } from "./scan.js";
import type { FerryServerClient } from "./server-client.js";

export interface DetectedArc {
  /** 0-based index in the mainline One Pace catalog. */
  index: number;
  arc: OnePaceArc;
  source: "disk" | "qbittorrent" | "catalog";
}

export interface NextArcSelection {
  /** Mainline arcs in canonical watch order (`special === false`). */
  mainlineCount: number;
  /** Highest-indexed mainline arc already present locally, in qBittorrent, or in the catalog. */
  latest: DetectedArc | null;
  /** The chosen arc to download, or null when already at the latest mainline arc. */
  target: {
    /** 1-based season index in the mainline catalog, or null for a special requested via `--arc`. */
    seasonNumber: number | null;
    arc: OnePaceArc;
  } | null;
}

/** Persisted in `<stateDir>/onepace-pending.json` for `--background` handoff to `daemon`. */
export interface PendingOnePaceJob {
  id: string;
  arcSlug: string;
  arcTitle: string;
  seasonNumber: number | null;
  hashes: string[];
  downloadsDir: string;
  createdAt: number;
}

export type MaintainRunner = (options: MaintainOptions) => Promise<MaintainResult>;

export interface OnePaceNextOptions {
  config: AgentConfig;
  log: Logger;
  /** Print what would be queued without submitting anything to qBittorrent. */
  dryRun?: boolean;
  /** Queue a specific arc by title or slug instead of auto-detecting the next one. */
  arc?: string;
  /** Override qBittorrent category (defaults to `config.qbittorrent.category`). */
  category?: string;
  /** Override base save path (defaults to `config.qbittorrent.savePath` or `<downloadsRoot>/one-pace`). */
  savePath?: string;
  /** Skip querying the cloud server catalog for previously cleaned-up seasons. */
  offline?: boolean;
  /**
   * Automatically remove finished torrents from qBittorrent and run `maintain` for
   * One Pace. Defaults to `true`; pass `false` (`--no-maintain`) to only queue torrents.
   */
  autoMaintain?: boolean;
  /**
   * When `autoMaintain` is true, hand off waiting + `maintain` to `ferry-agent daemon`
   * via `<stateDir>/onepace-pending.json` instead of blocking in the foreground.
   */
  background?: boolean;
  /** Polling interval in ms while waiting in the foreground (default 5000). */
  pollIntervalMs?: number;
  /** Dependency injection for tests. */
  catalog?: OnePaceCatalog;
  qbitClient?: QBittorrentClient;
  serverClient?: FerryServerClient;
  maintainFn?: MaintainRunner;
  sleepFn?: (ms: number) => Promise<void>;
}

export interface OnePaceNextReport {
  status:
    | "queued"
    | "queued-background"
    | "maintained"
    | "maintain-aborted"
    | "dry-run"
    | "already-queued"
    | "up-to-date";
  latest: DetectedArc | null;
  target: NextArcSelection["target"];
  torrents: SelectedArcTorrent[];
  queued: SelectedArcTorrent[];
  alreadyQueued: SelectedArcTorrent[];
  category: string;
  savePath: string;
  maintainOutcome?: MaintainResult;
  pendingJob?: PendingOnePaceJob;
}

/**
 * Match a folder name (e.g. `Season 24 - Impel Down` or `Season 24`) to a mainline arc.
 * Matching by arc title takes precedence over the season number so custom numbering or
 * omitted cover-story arcs never shift the lookup.
 */
function matchSeasonToMainlineIndex(
  seasonName: string | null,
  seasonNumber: number,
  mainline: OnePaceArc[],
  catalog: OnePaceCatalog,
): number {
  if (seasonName) {
    const matched = findOnePaceArc(catalog, seasonName);
    if (matched) {
      const idx = mainline.findIndex((a) => a.slug === matched.slug);
      if (idx >= 0) return idx;
    }
  }
  const byNumber = seasonNumber - 1;
  return byNumber >= 0 && byNumber < mainline.length ? byNumber : -1;
}

/** Scan configured library roots for One Pace season folders on disk. */
export async function detectDiskArcs(
  libraryRoots: string[],
  catalog: OnePaceCatalog,
): Promise<DetectedArc[]> {
  const mainline = catalog.arcs.filter((a) => !a.special);
  const found = new Map<number, DetectedArc>();

  for (const root of libraryRoots) {
    let shows;
    try {
      shows = await readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const show of shows) {
      if (!show.isDirectory() || !isOnePaceShow(show.name)) continue;
      let children;
      try {
        children = await readdir(join(root, show.name), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const child of children) {
        if (!child.isDirectory()) continue;
        const parsed = parseSeasonDirName(child.name);
        if (!parsed) continue;
        const idx = matchSeasonToMainlineIndex(parsed.title, parsed.season, mainline, catalog);
        if (idx >= 0 && !found.has(idx)) {
          found.set(idx, { index: idx, arc: mainline[idx]!, source: "disk" });
        }
      }
    }
  }

  return [...found.values()].sort((a, b) => a.index - b.index);
}

/** Match torrents already in qBittorrent back to mainline One Pace arcs by infohash. */
export function detectQBittorrentArcs(
  torrents: QBittorrentTorrent[],
  catalog: OnePaceCatalog,
): DetectedArc[] {
  const hashes = new Set(torrents.map((t) => t.hash.toLowerCase()));
  if (hashes.size === 0) return [];
  const mainline = catalog.arcs.filter((a) => !a.special);
  const found: DetectedArc[] = [];

  for (let i = 0; i < mainline.length; i++) {
    const arc = mainline[i]!;
    const arcTorrents = selectArcTorrents(arc);
    if (arcTorrents.some((t) => hashes.has(t.hash))) {
      found.push({ index: i, arc, source: "qbittorrent" });
    }
  }
  return found;
}

/**
 * Pure selection logic: given the catalog and all detected arcs (disk, qBittorrent,
 * server catalog), pick the next mainline arc after the highest detected index — or
 * resolve an explicit `--arc` override.
 */
export function selectNextOnePaceArc(
  catalog: OnePaceCatalog,
  detected: DetectedArc[],
  explicitArc?: string,
): NextArcSelection {
  const mainline = catalog.arcs.filter((a) => !a.special);
  const latest =
    detected.length > 0
      ? detected.reduce((best, cur) => (cur.index > best.index ? cur : best))
      : null;

  if (explicitArc) {
    const matched = findOnePaceArc(catalog, explicitArc);
    if (!matched) {
      throw new Error(`unknown One Pace arc "${explicitArc}"`);
    }
    const mainlineIdx = mainline.findIndex((a) => a.slug === matched.slug);
    return {
      mainlineCount: mainline.length,
      latest,
      target: {
        seasonNumber: mainlineIdx >= 0 ? mainlineIdx + 1 : null,
        arc: matched,
      },
    };
  }

  const nextIndex = latest ? latest.index + 1 : 0;
  if (nextIndex >= mainline.length) {
    return { mainlineCount: mainline.length, latest, target: null };
  }
  return {
    mainlineCount: mainline.length,
    latest,
    target: {
      seasonNumber: nextIndex + 1,
      arc: mainline[nextIndex]!,
    },
  };
}

// ---------------------------------------------------------------------------
// Pending background jobs (stored in <stateDir>/onepace-pending.json)
// ---------------------------------------------------------------------------

export async function loadPendingOnePaceJobs(stateDir: string): Promise<PendingOnePaceJob[]> {
  const file = statePaths(stateDir).onePacePendingFile;
  try {
    const raw = JSON.parse(await readFile(file, "utf8")) as { jobs?: unknown };
    return Array.isArray(raw?.jobs) ? (raw.jobs as PendingOnePaceJob[]) : [];
  } catch {
    return [];
  }
}

export async function savePendingOnePaceJobs(stateDir: string, jobs: PendingOnePaceJob[]): Promise<void> {
  const file = statePaths(stateDir).onePacePendingFile;
  await atomicWriteJson(file, { jobs }, 2);
}

async function addPendingOnePaceJob(stateDir: string, job: PendingOnePaceJob): Promise<void> {
  const jobs = await loadPendingOnePaceJobs(stateDir);
  const filtered = jobs.filter((j) => j.arcSlug !== job.arcSlug);
  filtered.push(job);
  await savePendingOnePaceJobs(stateDir, filtered);
}

/**
 * Re-read the pending file before removing completed/dropped jobs so any job queued
 * by `ferry-agent onepace next --background` while `maintain` was running is preserved.
 */
async function removePendingOnePaceJobs(stateDir: string, slugsToRemove: ReadonlySet<string>): Promise<number> {
  if (slugsToRemove.size === 0) return (await loadPendingOnePaceJobs(stateDir)).length;
  const latest = await loadPendingOnePaceJobs(stateDir);
  const remaining = latest.filter((j) => !slugsToRemove.has(j.arcSlug));
  await savePendingOnePaceJobs(stateDir, remaining);
  return remaining.length;
}

// ---------------------------------------------------------------------------
// Waiting, removing from qBittorrent, and running maintain
// ---------------------------------------------------------------------------

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Resolve the isolated per-arc staging directory. Putting each arc in its own
 * `<base>/<arcSlug>` folder ensures `maintain` only processes that arc's finished
 * files even when other downloads sit in `downloadsRoot` or another arc is in flight.
 */
function resolveArcSavePath(config: AgentConfig, explicitSavePath: string | undefined, arcSlug: string): string {
  const base =
    explicitSavePath && explicitSavePath.length > 0
      ? explicitSavePath
      : config.qbittorrent.savePath.length > 0
        ? config.qbittorrent.savePath
        : join(config.downloadsRoot, "one-pace");
  return join(base, arcSlug);
}

/**
 * Poll qBittorrent until every hash in `hashes` is complete (`progress >= 1` and not
 * checking/moving). Tolerates a few initial polls while qBittorrent ingests newly
 * added magnet links before failing on disappeared torrents.
 */
async function waitForTorrentsComplete(options: {
  qbit: QBittorrentClient;
  hashes: string[];
  arcTitle: string;
  log: Logger;
  pollIntervalMs: number;
  sleepFn: (ms: number) => Promise<void>;
}): Promise<void> {
  const { qbit, hashes, arcTitle, log, pollIntervalMs, sleepFn } = options;
  const expected = new Set(hashes.map((h) => h.toLowerCase()));
  let lastLoggedPct = -1;
  let missingPolls = 0;

  for (;;) {
    const list = await qbit.listTorrents(hashes);
    const byHash = new Map(list.map((t) => [t.hash.toLowerCase(), t]));
    const present = [...expected].map((h) => byHash.get(h)).filter((t): t is QBittorrentTorrent => Boolean(t));

    if (present.length < expected.size) {
      missingPolls += 1;
      // Newly submitted magnets can take a moment to register in qBittorrent.
      if (missingPolls > 10) {
        throw new Error(
          `expected ${expected.size} torrent(s) for "${arcTitle}" in qBittorrent, ` +
            `but only ${present.length} found (was a torrent removed manually?)`,
        );
      }
      await sleepFn(pollIntervalMs);
      continue;
    }

    missingPolls = 0;
    const doneCount = present.filter(isTorrentComplete).length;
    const avgPct = Math.floor((present.reduce((sum, t) => sum + t.progress, 0) / present.length) * 100);
    if (avgPct !== lastLoggedPct) {
      log.info(`downloading "${arcTitle}": ${avgPct}% (${doneCount}/${present.length} torrent(s) complete)`);
      lastLoggedPct = avgPct;
    }

    if (doneCount === present.length) {
      return;
    }
    await sleepFn(pollIntervalMs);
  }
}

/**
 * Remove completed torrents from qBittorrent (keeping their files on disk) and run
 * `ferry-agent maintain --show "One Pace"` against the arc's staging directory.
 */
async function finalizeOnePaceArc(options: {
  config: AgentConfig;
  log: Logger;
  qbit: QBittorrentClient;
  hashes: string[];
  downloadsDir: string;
  arcTitle: string;
  maintainFn: MaintainRunner;
}): Promise<MaintainResult> {
  const { config, log, qbit, hashes, downloadsDir, arcTitle, maintainFn } = options;

  // Run maintain first so a transient maintain error leaves the torrent intact in
  // qBittorrent for the next retry instead of orphaning files in downloadsDir.
  log.info(`running maintain for "One Pace" from ${downloadsDir}`);
  const outcome = await maintainFn({
    config,
    log,
    showName: "One Pace",
    downloadsDir,
    mode: "local",
    register: true,
  });

  // Remove the torrent entries now that maintain has finished (keeping any remaining
  // files on disk) so qBittorrent is not left with broken "Missing Files" entries.
  log.info(`removing ${hashes.length} completed torrent(s) for "${arcTitle}" from qBittorrent (keeping files)`);
  await qbit.deleteTorrents(hashes, false);
  return outcome;
}

export interface ProcessPendingOptions {
  config: AgentConfig;
  log: Logger;
  qbitClient?: QBittorrentClient;
  maintainFn?: MaintainRunner;
}

export interface ProcessPendingResult {
  checked: number;
  maintained: string[];
  dropped: string[];
  stillPending: number;
}

/**
 * Called periodically by `ferry-agent daemon` to finalize any arcs queued with
 * `ferry-agent onepace next --background`. Does zero network I/O when no jobs are pending.
 */
export async function processPendingOnePaceJobs(
  options: ProcessPendingOptions,
): Promise<ProcessPendingResult> {
  const { config, log } = options;
  const jobs = await loadPendingOnePaceJobs(config.stateDir);
  if (jobs.length === 0) {
    return { checked: 0, maintained: [], dropped: [], stillPending: 0 };
  }

  const qbit =
    options.qbitClient ??
    new QBittorrentClient({
      url: config.qbittorrent.url,
      username: config.qbittorrent.username,
      password: config.qbittorrent.password,
    });
  const maintainFn = options.maintainFn ?? maintain;

  const completedSlugs = new Set<string>();
  const maintained: string[] = [];
  const dropped: string[] = [];

  for (const job of jobs) {
    const list = await qbit.listTorrents(job.hashes);
    const byHash = new Map(list.map((t) => [t.hash.toLowerCase(), t]));
    const present = job.hashes
      .map((h) => byHash.get(h.toLowerCase()))
      .filter((t): t is QBittorrentTorrent => Boolean(t));

    if (present.length === 0) {
      log.warn(`daemon: pending One Pace job "${job.arcTitle}" has no torrents left in qBittorrent; dropping job`);
      dropped.push(job.arcSlug);
      completedSlugs.add(job.arcSlug);
      continue;
    }

    if (present.length < job.hashes.length || !present.every(isTorrentComplete)) {
      continue;
    }

    log.info(`daemon: One Pace "${job.arcTitle}" finished downloading; running maintain and removing from qBittorrent`);
    try {
      const outcome = await finalizeOnePaceArc({
        config,
        log,
        qbit,
        hashes: job.hashes,
        downloadsDir: job.downloadsDir,
        arcTitle: job.arcTitle,
        maintainFn,
      });
      if (outcome.status === "aborted") {
        log.warn(
          `daemon: maintain aborted for "${job.arcTitle}" (${outcome.violations.length} violation(s)); ` +
            `leaving files in ${job.downloadsDir} for manual inspection`,
        );
      } else if (outcome.status === "completed") {
        log.info(
          `daemon: maintain ${outcome.runId} filed ${outcome.result.filed.length} episode(s) for "${job.arcTitle}"`,
        );
      }
      maintained.push(job.arcSlug);
      completedSlugs.add(job.arcSlug);
    } finally {
      // Flush progress per job so a failure on job N+1 doesn't lose job N's completion.
      if (completedSlugs.size > 0) {
        await removePendingOnePaceJobs(config.stateDir, completedSlugs);
        completedSlugs.clear();
      }
    }
  }

  const stillPending = await removePendingOnePaceJobs(config.stateDir, completedSlugs);
  return {
    checked: jobs.length,
    maintained,
    dropped,
    stillPending,
  };
}

/** Queue the next un-downloaded One Pace arc in qBittorrent and optionally run maintain. */
export async function queueNextOnePaceArc(options: OnePaceNextOptions): Promise<OnePaceNextReport> {
  const { config, log } = options;
  const dryRun = options.dryRun === true;
  const autoMaintain = options.autoMaintain ?? true;
  const background = options.background === true;
  const category = options.category ?? config.qbittorrent.category;

  log.section(dryRun ? "onepace next (dry run)" : "onepace next");

  const catalog = options.catalog ?? (await fetchOnePaceCatalog());
  const mainline = catalog.arcs.filter((a) => !a.special);
  log.info(`One Pace catalog: ${mainline.length} mainline arc(s) from ${catalog.sourceUrl}`);

  const detected: DetectedArc[] = await detectDiskArcs(config.libraryRoots, catalog);
  log.info(`found ${detected.length} One Pace season(s) on disk`);

  // Best-effort catalog lookup so a library whose watched seasons were all cleaned up
  // still advances past the last watched season instead of restarting at Romance Dawn.
  if (!options.offline && !options.arc) {
    try {
      const server = options.serverClient ?? clientFor(config);
      const snapshot = await server.syncAll("0");
      for (const ep of snapshot.episodes.values()) {
        if (!isOnePaceShow(ep.show)) continue;
        const relParts = ep.relPath.replace(/\\/g, "/").split("/");
        const seasonSegment = relParts.find((p) => parseSeasonDirName(p) !== null);
        const parsed = seasonSegment ? parseSeasonDirName(seasonSegment) : null;
        const idx = matchSeasonToMainlineIndex(parsed?.title ?? null, parsed?.season ?? ep.season, mainline, catalog);
        if (idx >= 0) {
          detected.push({ index: idx, arc: mainline[idx]!, source: "catalog" });
        }
      }
    } catch (e) {
      log.warn(`could not read server catalog (continuing with local state): ${(e as Error).message}`);
    }
  }

  const qbit =
    options.qbitClient ??
    new QBittorrentClient({
      url: config.qbittorrent.url,
      username: config.qbittorrent.username,
      password: config.qbittorrent.password,
    });

  let existingTorrents: QBittorrentTorrent[] = [];
  try {
    existingTorrents = await qbit.listTorrents();
    log.info(`qBittorrent: ${existingTorrents.length} existing torrent(s)`);
  } catch (e) {
    if (!dryRun) throw e;
    log.warn(`qBittorrent unreachable during dry run (assuming 0 queued): ${(e as Error).message}`);
  }

  detected.push(...detectQBittorrentArcs(existingTorrents, catalog));

  const selection = selectNextOnePaceArc(catalog, detected, options.arc);
  if (selection.latest) {
    log.info(
      `latest detected arc: #${selection.latest.index + 1} ${selection.latest.arc.title} (${selection.latest.source})`,
    );
  }

  if (!selection.target) {
    log.info("already at the latest mainline One Pace arc");
    return {
      status: "up-to-date",
      latest: selection.latest,
      target: null,
      torrents: [],
      queued: [],
      alreadyQueued: [],
      category,
      savePath: "",
    };
  }

  const target = selection.target;
  const savePath = resolveArcSavePath(config, options.savePath, target.arc.slug);
  const origin = new URL(catalog.sourceUrl).origin;
  const torrents = selectArcTorrents(target.arc, origin);
  if (torrents.length === 0) {
    throw new Error(`One Pace arc "${target.arc.title}" has no downloadable torrents`);
  }

  const existingHashes = new Set(existingTorrents.map((t) => t.hash.toLowerCase()));
  const alreadyQueued = torrents.filter((t) => existingHashes.has(t.hash));
  const toQueue = torrents.filter((t) => !existingHashes.has(t.hash));

  log.info(
    `next arc: ${target.seasonNumber ? `#${target.seasonNumber} ` : ""}` +
      `${target.arc.title} (${torrents.length} torrent(s), ${toQueue.length} to queue, ${alreadyQueued.length} already in qBittorrent)`,
  );

  if (dryRun) {
    return {
      status: "dry-run",
      latest: selection.latest,
      target,
      torrents,
      queued: toQueue,
      alreadyQueued,
      category,
      savePath,
    };
  }

  if (toQueue.length > 0) {
    await mkdir(savePath, { recursive: true });
    await qbit.addTorrents({
      urls: toQueue.map((t) => t.magnetHref),
      ...(category ? { category } : {}),
      savePath,
    });
    log.info(`queued ${toQueue.length} torrent(s) in qBittorrent -> ${savePath} (category: ${category || "none"})`);
  } else if (!autoMaintain) {
    return {
      status: "already-queued",
      latest: selection.latest,
      target,
      torrents,
      queued: [],
      alreadyQueued,
      category,
      savePath,
    };
  }

  if (!autoMaintain) {
    return {
      status: "queued",
      latest: selection.latest,
      target,
      torrents,
      queued: toQueue,
      alreadyQueued,
      category,
      savePath,
    };
  }

  const allHashes = torrents.map((t) => t.hash);

  if (background) {
    const job: PendingOnePaceJob = {
      id: `${formatRunId(new Date())}-${target.arc.slug}`,
      arcSlug: target.arc.slug,
      arcTitle: target.arc.title,
      seasonNumber: target.seasonNumber,
      hashes: allHashes,
      downloadsDir: savePath,
      createdAt: Date.now(),
    };
    await addPendingOnePaceJob(config.stateDir, job);
    log.info(
      `registered background job "${job.id}" for ferry-agent daemon ` +
        `(will remove torrents and run maintain when download finishes)`,
    );
    return {
      status: "queued-background",
      latest: selection.latest,
      target,
      torrents,
      queued: toQueue,
      alreadyQueued,
      category,
      savePath,
      pendingJob: job,
    };
  }

  // Foreground wait-and-maintain (default).
  await waitForTorrentsComplete({
    qbit,
    hashes: allHashes,
    arcTitle: target.arc.title,
    log,
    pollIntervalMs: options.pollIntervalMs ?? 5_000,
    sleepFn: options.sleepFn ?? defaultSleep,
  });

  const outcome = await finalizeOnePaceArc({
    config,
    log,
    qbit,
    hashes: allHashes,
    downloadsDir: savePath,
    arcTitle: target.arc.title,
    maintainFn: options.maintainFn ?? maintain,
  });

  return {
    status: outcome.status === "aborted" ? "maintain-aborted" : "maintained",
    latest: selection.latest,
    target,
    torrents,
    queued: toQueue,
    alreadyQueued,
    category,
    savePath,
    maintainOutcome: outcome,
  };
}
