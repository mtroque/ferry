/**
 * The automatic download window.
 *
 * One rule, the same on every device, with no per-show settings:
 *
 *   > each device keeps the **next 20 unwatched episodes** of each show downloaded,
 *   > in show order.
 *
 * "Show order" is `(season, episode)` ascending. "Unwatched" is the merged watched flag
 * from the server, which is why the target set has to be recomputed after every sync:
 * the other device finishing three episodes slides this device's window forward by
 * three, without this device playing anything.
 *
 * These are pure functions over already-merged state. The Kotlin mirror in
 * `android/.../download/DownloadWindow.kt` implements the same rule against the same
 * cases, so the phone and the tablet can never disagree about what they should be
 * holding.
 */
import type { CatalogEpisode, EpisodeState } from "./types.js";

/** How many unwatched episodes of each show a device keeps downloaded. */
export const WINDOW_SIZE = 20;

/** Free space never consumed by downloads, so the device stays usable. */
export const STORAGE_RESERVE_BYTES = 2 * 1024 * 1024 * 1024;

/** The minimum an episode is assumed to cost when the catalog has no size yet. */
const ASSUMED_EPISODE_BYTES = 350 * 1024 * 1024;

export interface WindowEpisode {
  id: string;
  show: string;
  season: number;
  episode: number;
  sizeBytes: number;
  /** False once `cleanup` has deleted the bytes: it can never be fetched again. */
  availableOnPc: boolean;
  removedAt: number | null;
}

/** Show order: season, then episode, then id so the order is total and stable. */
export function compareShowOrder(a: WindowEpisode, b: WindowEpisode): number {
  return a.season - b.season || a.episode - b.episode || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Order across shows: alphabetical by show name, then show order within each show. */
function compareTargetOrder(a: WindowEpisode, b: WindowEpisode): number {
  if (a.show !== b.show) return a.show < b.show ? -1 : 1;
  return compareShowOrder(a, b);
}

export function toWindowEpisode(episode: CatalogEpisode): WindowEpisode {
  return {
    id: episode.id,
    show: episode.show,
    season: episode.season,
    episode: episode.episode,
    sizeBytes: episode.sizeBytes,
    availableOnPc: episode.availableOnPc,
    removedAt: episode.removedAt,
  };
}

export interface WindowInput {
  episodes: WindowEpisode[];
  /** Merged state by episode id. A missing entry means "never touched" = unwatched. */
  watched: (episodeId: string) => boolean;
  /** Defaults to WINDOW_SIZE; a parameter only so the tests can use small windows. */
  size?: number;
  /** Shows excluded from automatic downloads by the user. */
  excludedShows?: ReadonlySet<string>;
}

/**
 * The target set: the first `size` unwatched episodes of each show, in show order.
 *
 * Episodes `cleanup` has already deleted from the PC are skipped rather than counted.
 * The bytes are gone for good, so counting them would park the window on top of a hole
 * and stop it ever filling. In the rolling-window workflow the two readings coincide
 * anyway — `cleanup` only ever deletes seasons that are *fully watched*, and those are
 * excluded by the watched test already.
 */
export function targetSet(input: WindowInput): WindowEpisode[] {
  const size = input.size ?? WINDOW_SIZE;
  const byShow = new Map<string, WindowEpisode[]>();
  for (const episode of input.episodes) {
    if (!episode.availableOnPc || episode.removedAt !== null) continue;
    if (input.excludedShows?.has(episode.show)) continue;
    if (input.watched(episode.id)) continue;
    const list = byShow.get(episode.show);
    if (list) list.push(episode);
    else byShow.set(episode.show, [episode]);
  }

  const out: WindowEpisode[] = [];
  for (const show of [...byShow.keys()].sort()) {
    out.push(...byShow.get(show)!.sort(compareShowOrder).slice(0, size));
  }
  return out;
}

export function watchedLookup(states: Iterable<EpisodeState>): (episodeId: string) => boolean {
  const set = new Set<string>();
  for (const state of states) if (state.watched) set.add(state.episodeId);
  return (episodeId) => set.has(episodeId);
}

// ---------------------------------------------------------------------------
// Storage-aware planning
// ---------------------------------------------------------------------------

export interface DownloadPlan {
  /** In show order, and only as far as the free space goes. */
  fetch: WindowEpisode[];
  /** In the target set, but there is no room. Surfaced in the UI, never an error. */
  skippedForSpace: WindowEpisode[];
  /** Bytes still needed to hold the whole target set. 0 when it all fits. */
  shortfallBytes: number;
  /** Target-set members already on disk — nothing to do. */
  alreadyHave: WindowEpisode[];
}

export interface PlanInput {
  target: WindowEpisode[];
  /** Episode ids whose bytes are already complete on this device. */
  have: Set<string>;
  /** Bytes free on the volume the downloads live on. */
  freeBytes: number;
  /** Bytes already committed to a partial download of a target episode. */
  partialBytes?: (episodeId: string) => number;
  reserveBytes?: number;
}

/**
 * Decide what to actually fetch.
 *
 * Episodes are taken in show order until the budget runs out, and the rest are reported
 * rather than attempted: "the next three fit" is a far more useful outcome than a disk
 * that fills and fails on episode nine. The caller shows `shortfallBytes` as a notice.
 */
export function planDownloads(input: PlanInput): DownloadPlan {
  const reserve = input.reserveBytes ?? STORAGE_RESERVE_BYTES;
  const partial = input.partialBytes ?? (() => 0);
  let budget = input.freeBytes - reserve;

  const plan: DownloadPlan = { fetch: [], skippedForSpace: [], shortfallBytes: 0, alreadyHave: [] };

  for (const episode of [...input.target].sort(compareTargetOrder)) {
    if (input.have.has(episode.id)) {
      plan.alreadyHave.push(episode);
      continue;
    }
    // Only the remaining bytes count against the budget: a download resumed at 80%
    // needs a fifth of the room a fresh one does.
    const total = episode.sizeBytes > 0 ? episode.sizeBytes : ASSUMED_EPISODE_BYTES;
    const need = Math.max(0, total - partial(episode.id));
    if (need > budget) {
      plan.skippedForSpace.push(episode);
      // Include any existing reserve deficit once (when budget starts negative),
      // then zero the budget so each subsequent skipped episode adds its full need.
      plan.shortfallBytes += need - budget;
      budget = 0;
      continue;
    }
    budget -= need;
    plan.fetch.push(episode);
  }
  return plan;
}

/**
 * Local copies that should be deleted: anything held that is not in the target set.
 *
 * That is one rule covering both cases the brief names — an episode that has been
 * watched, and an episode in an earlier season that the window has moved past.
 */
export function prunable(have: Iterable<string>, target: WindowEpisode[]): string[] {
  const keep = new Set(target.map((e) => e.id));
  return [...have].filter((id) => !keep.has(id)).sort();
}
