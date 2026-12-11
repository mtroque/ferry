/**
 * Pending-job persistence, torrent completion polling, and maintain finalization
 * for `ferry-agent onepace next` (both foreground and `--background` daemon handoff).
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentConfig } from "../config.js";
import { atomicWriteJson } from "../fs-utils.js";
import type { Logger } from "../log.js";
import { maintain, type MaintainOptions, type MaintainResult } from "../maintain/index.js";
import { statePaths } from "../paths.js";
import {
  isTorrentComplete,
  qbitClientFor,
  type QBittorrentClient,
  type QBittorrentTorrent,
} from "../qbittorrent.js";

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

export const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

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

export async function addPendingOnePaceJob(stateDir: string, job: PendingOnePaceJob): Promise<void> {
  const jobs = await loadPendingOnePaceJobs(stateDir);
  const filtered = jobs.filter((j) => j.arcSlug !== job.arcSlug);
  filtered.push(job);
  await savePendingOnePaceJobs(stateDir, filtered);
}

/**
 * Re-read the pending file before removing completed/dropped jobs so any job queued
 * by `ferry-agent onepace next --background` while `maintain` was running is preserved.
 */
export async function removePendingOnePaceJobs(
  stateDir: string,
  slugsToRemove: ReadonlySet<string>,
): Promise<number> {
  if (slugsToRemove.size === 0) return (await loadPendingOnePaceJobs(stateDir)).length;
  const latest = await loadPendingOnePaceJobs(stateDir);
  const remaining = latest.filter((j) => !slugsToRemove.has(j.arcSlug));
  await savePendingOnePaceJobs(stateDir, remaining);
  return remaining.length;
}

/**
 * Resolve the isolated per-arc staging directory. Putting each arc in its own
 * `<base>/<arcSlug>` folder ensures `maintain` only processes that arc's finished
 * files even when other downloads sit in `downloadsRoot` or another arc is in flight.
 */
export function resolveArcSavePath(
  config: AgentConfig,
  explicitSavePath: string | undefined,
  arcSlug: string,
): string {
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
export async function waitForTorrentsComplete(options: {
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
    const present = [...expected]
      .map((h) => byHash.get(h))
      .filter((t): t is QBittorrentTorrent => Boolean(t));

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
    const avgPct = Math.floor(
      (present.reduce((sum, t) => sum + t.progress, 0) / present.length) * 100,
    );
    if (avgPct !== lastLoggedPct) {
      log.info(
        `downloading "${arcTitle}": ${avgPct}% (${doneCount}/${present.length} torrent(s) complete)`,
      );
      lastLoggedPct = avgPct;
    }

    if (doneCount === present.length) {
      return;
    }
    await sleepFn(pollIntervalMs);
  }
}

/**
 * Run `ferry-agent maintain --show "One Pace"` against the arc's staging directory,
 * then remove the completed torrents from qBittorrent (keeping any remaining files on disk).
 */
export async function finalizeOnePaceArc(options: {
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
  log.info(
    `removing ${hashes.length} completed torrent(s) for "${arcTitle}" from qBittorrent (keeping files)`,
  );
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

  const qbit = options.qbitClient ?? qbitClientFor(config);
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
      log.warn(
        `daemon: pending One Pace job "${job.arcTitle}" has no torrents left in qBittorrent; dropping job`,
      );
      dropped.push(job.arcSlug);
      completedSlugs.add(job.arcSlug);
      continue;
    }

    if (present.length < job.hashes.length || !present.every(isTorrentComplete)) {
      continue;
    }

    log.info(
      `daemon: One Pace "${job.arcTitle}" finished downloading; running maintain and removing from qBittorrent`,
    );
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
