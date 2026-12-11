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
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { parseSeasonDirName } from "@ferry/shared";
import type { AgentConfig } from "./config.js";
import { toPosix } from "./fs-utils.js";
import type { Logger } from "./log.js";
import { maintain, type MaintainResult } from "./maintain/index.js";
import {
  fetchOnePaceCatalog,
  findOnePaceArc,
  isOnePaceShow,
  selectArcTorrents,
  type OnePaceArc,
  type OnePaceCatalog,
  type SelectedArcTorrent,
} from "./maintain/onepace.js";
import {
  addPendingOnePaceJob,
  defaultSleep,
  finalizeOnePaceArc,
  loadPendingOnePaceJobs,
  processPendingOnePaceJobs,
  resolveArcSavePath,
  savePendingOnePaceJobs,
  waitForTorrentsComplete,
  type MaintainRunner,
  type PendingOnePaceJob,
  type ProcessPendingOptions,
  type ProcessPendingResult,
} from "./onepace/jobs.js";
import { formatRunId } from "./paths.js";
import { qbitClientFor, type QBittorrentClient, type QBittorrentTorrent } from "./qbittorrent.js";
import { clientFor } from "./scan.js";
import type { FerryServerClient } from "./server-client.js";

export {
  loadPendingOnePaceJobs,
  processPendingOnePaceJobs,
  savePendingOnePaceJobs,
  type MaintainRunner,
  type PendingOnePaceJob,
  type ProcessPendingOptions,
  type ProcessPendingResult,
};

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
        const relParts = toPosix(ep.relPath).split("/");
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

  const qbit = options.qbitClient ?? qbitClientFor(config);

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
