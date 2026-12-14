/**
 * `ferry-agent cleanup` — delete seasons I have finished watching.
 *
 * The rule is narrow on purpose: a season folder goes only if every episode in it is
 * marked watched on the server, fetched fresh at run time. An unreachable server
 * deletes nothing. A partially watched season deletes nothing. Stray files are reported
 * and never touched, and remaining seasons are never renumbered.
 */
import { readdir, rm, rmdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { EpisodeState } from "@ferry/shared";
import type { AgentConfig } from "./config.js";
import { toPosix } from "./fs-utils.js";
import { buildIndex, isVideo, saveIndex, walkFiles, type LibraryEntry } from "./library.js";
import type { Logger } from "./log.js";
import { clientFor } from "./scan.js";
import { FerryServerClient } from "./server-client.js";

const GIB = 1024 * 1024 * 1024;

export interface SeasonGroup {
  key: string;
  show: string;
  season: number;
  dir: string;
  entries: LibraryEntry[];
}

export interface SeasonDecision {
  group: SeasonGroup;
  deletable: boolean;
  reason: string;
  unwatched: number;
  unregistered: number;
}

export interface CleanupReport {
  decisions: SeasonDecision[];
  deletedSeasons: {
    show: string;
    season: number;
    dir: string;
    files: number;
    bytes: number;
    episodeIds: string[];
  }[];
  strayFiles: string[];
  markedRemoved: number;
}

export function groupSeasons(entries: LibraryEntry[]): SeasonGroup[] {
  const groups = new Map<string, SeasonGroup>();
  for (const entry of entries) {
    const key = `${entry.libraryRoot} ${entry.show} ${entry.season}`;
    const existing = groups.get(key);
    if (existing) {
      existing.entries.push(entry);
      continue;
    }
    groups.set(key, {
      key,
      show: entry.show,
      season: entry.season,
      dir: toPosix(dirname(entry.path)),
      entries: [entry],
    });
  }
  return [...groups.values()].sort((a, b) => a.show.localeCompare(b.show) || a.season - b.season);
}

export function decideSeason(
  group: SeasonGroup,
  states: Map<string, EpisodeState>,
  catalogIds: Set<string>,
): SeasonDecision {
  let unwatched = 0;
  let unregistered = 0;
  for (const entry of group.entries) {
    // An episode on disk the server has never heard of blocks the delete. Treating it
    // as "not watched" would reach the same outcome, but the reason matters in the log.
    if (!catalogIds.has(entry.episodeId)) unregistered += 1;
    else if (states.get(entry.episodeId)?.watched !== true) unwatched += 1;
  }

  if (unregistered > 0) {
    return {
      group,
      deletable: false,
      reason: `${unregistered} episode(s) are not in the server catalog - run scan first`,
      unwatched,
      unregistered,
    };
  }
  if (unwatched > 0) {
    return {
      group,
      deletable: false,
      reason: `${unwatched} of ${group.entries.length} episode(s) are not watched`,
      unwatched,
      unregistered,
    };
  }
  return {
    group,
    deletable: true,
    reason: `all ${group.entries.length} episode(s) watched`,
    unwatched: 0,
    unregistered: 0,
  };
}

export interface CleanupOptions {
  config: AgentConfig;
  log: Logger;
  /** Report what would happen and change nothing. */
  dryRun?: boolean;
  /** Limit to one show. */
  show?: string;
  client?: FerryServerClient;
}

export async function cleanup(options: CleanupOptions): Promise<CleanupReport> {
  const { config, log } = options;
  const client = options.client ?? clientFor(config);

  log.section(options.dryRun ? "cleanup (dry run)" : "cleanup");

  // Fetched fresh, every run, by draining the change feed from cursor 0. This is the
  // safety mechanism: if the server is unreachable, or any page of the feed fails, this
  // throws and nothing is deleted. A partial view must never be mistaken for a
  // complete one, which is why `syncAll` has no "best effort" mode.
  let states: Map<string, EpisodeState>;
  let catalogIds: Set<string>;
  try {
    let pages = 0;
    const snapshot = await client.syncAll("0", () => {
      pages += 1;
    });
    states = snapshot.states;
    catalogIds = new Set(snapshot.episodes.keys());
    log.info(
      `server state: ${states.size} episode(s) with state, ${catalogIds.size} in the catalog ` +
        `(${pages} page(s) of the change feed)`,
    );
  } catch (e) {
    log.error(`server unreachable (${(e as Error).message}) - deleting nothing`);
    throw e;
  }

  const { index } = await buildIndex(config, { probe: false });
  await saveIndex(config.stateDir, index);
  // Cleanup operates on episodic series seasons only — movies are kept on disk so a
  // franchise folder is never deleted or flagged as stray videos.
  const seriesEntries = index.entries.filter((e) => e.mediaType !== "movie");
  const entries = options.show ? seriesEntries.filter((e) => e.show === options.show) : seriesEntries;
  const groups = groupSeasons(entries);
  log.info(`${groups.length} season folder(s) on disk`);

  const report: CleanupReport = { decisions: [], deletedSeasons: [], strayFiles: [], markedRemoved: 0 };

  // Stray videos in a show root (not inside a Season NN folder) are reported, never
  // deleted: they are as likely to be something I put there on purpose as a mistake.
  const showDirs = new Set(entries.map((e) => join(e.libraryRoot, e.show)));
  for (const showDir of showDirs) {
    let children;
    try {
      children = await readdir(showDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const child of children) {
      if (child.isFile() && isVideo(child.name)) {
        const stray = toPosix(join(showDir, child.name));
        report.strayFiles.push(stray);
        log.warn(`stray video in a show root (left alone): ${stray}`);
      }
    }
  }

  for (const group of groups) {
    const decision = decideSeason(group, states, catalogIds);
    report.decisions.push(decision);

    if (!decision.deletable) {
      log.info(`keeping ${group.show} season ${group.season}: ${decision.reason}`);
      continue;
    }

    const files = await walkFiles(group.dir);
    const sizes = await Promise.all(files.map(async (f) => (await stat(f)).size));
    const bytes = sizes.reduce((a, b) => a + b, 0);
    const episodeIds = group.entries.map((e) => e.episodeId);
    const summary = `${files.length} file(s), ${(bytes / GIB).toFixed(2)} GiB`;

    if (options.dryRun) {
      log.info(`would delete ${group.show} season ${group.season}: ${summary} (${decision.reason})`);
      report.deletedSeasons.push({
        show: group.show,
        season: group.season,
        dir: group.dir,
        files: files.length,
        bytes,
        episodeIds,
      });
      continue;
    }

    log.info(`deleting ${group.show} season ${group.season}: ${summary}`);
    for (const file of files) {
      await rm(file, { force: true });
      log.info(`deleted ${file}`);
    }
    try {
      await rmdir(group.dir);
      log.info(`removed ${group.dir}`);
    } catch {
      log.warn(`left ${group.dir} in place: not empty after deleting its files`);
    }

    const removed = await client.markRemoved(episodeIds);
    report.markedRemoved += removed.removed;
    log.info(`marked ${removed.removed} episode(s) removed in the server catalog`);

    report.deletedSeasons.push({
      show: group.show,
      season: group.season,
      dir: group.dir,
      files: files.length,
      bytes,
      episodeIds,
    });
  }

  if (!options.dryRun && report.deletedSeasons.length > 0) {
    const { index: rebuilt } = await buildIndex(config, { probe: false });
    await saveIndex(config.stateDir, rebuilt);
    log.info(`index rebuilt: ${rebuilt.entries.length} episode(s) remain`);
  }

  log.info(
    `cleanup finished: ${report.deletedSeasons.length} season(s) ${options.dryRun ? "would be " : ""}deleted, ` +
      `${report.decisions.filter((d) => !d.deletable).length} kept, ${report.strayFiles.length} stray file(s) reported`,
  );
  return report;
}
