/**
 * Merge rules for playback state. Pure functions, no I/O — the server applies them
 * inside a transaction, and the tests in test/merge.test.ts hammer them with
 * out-of-order and duplicate events.
 *
 * Every function returns the new state, or `null` meaning "nothing changed" — which
 * is how the server decides whether to append a change row. Ignored duplicates must
 * not inflate every other client's catch-up.
 */
import type { EpisodeState, SyncEvent } from "./types.js";
import { isEpisodeId } from "./episode-id.js";

/**
 * Progress at or beyond this fraction of the duration also marks an episode watched.
 * Server, agent and the Android player all read this constant so the three can never
 * disagree about what "watched" means.
 */
export const WATCHED_THRESHOLD = 0.9;

/** A state that no event has touched yet. `at: -1` so an event stamped 0 still applies. */
export function initialState(episodeId: string): EpisodeState {
  return { episodeId, positionMs: 0, durationMs: 0, at: -1, watched: false, watchedAt: null };
}

export function crossesWatchedThreshold(positionMs: number, durationMs: number): boolean {
  return durationMs > 0 && positionMs >= durationMs * WATCHED_THRESHOLD;
}

function markWatched(state: EpisodeState, at: number): EpisodeState | null {
  const watchedAt = state.watchedAt ?? -1;
  if (state.watched) {
    // Already watched: ratchet watchedAt forward so a later `unwatched` must genuinely
    // be newer than the most recent watch. The flag itself cannot change here.
    if (at <= watchedAt) return null;
    return { ...state, watchedAt: at };
  }
  // Ties go to watched: `>=`, against `unwatched`'s strict `>`.
  if (at < watchedAt) return null;
  return { ...state, watched: true, watchedAt: at };
}

function markUnwatched(state: EpisodeState, at: number): EpisodeState | null {
  if (!state.watched) return null;
  if (at <= (state.watchedAt ?? -1)) return null;
  return {
    ...state,
    positionMs: 0,
    at: Math.max(state.at, at),
    watched: false,
    watchedAt: at,
  };
}

function applyProgress(
  state: EpisodeState,
  ev: Extract<SyncEvent, { type: "progress" }>,
): EpisodeState | null {
  // Stale progress from before an explicit `unwatched` reset cannot resurrect
  // progress that the user intentionally cleared.
  if (!state.watched && state.watchedAt !== null && ev.at <= state.watchedAt) {
    return null;
  }
  // Furthest position wins: always keep the latest point in the episode so a stale
  // device (e.g. a tablet unlocked later on an earlier timestamp) can never rewind
  // progress made on another device. First progress event (`state.at === -1`) always applies.
  if (state.at !== -1 && ev.positionMs <= state.positionMs) {
    return null;
  }
  let next: EpisodeState = {
    ...state,
    positionMs: ev.positionMs,
    durationMs: ev.durationMs,
    at: Math.max(state.at, ev.at),
  };
  if (crossesWatchedThreshold(ev.positionMs, ev.durationMs)) {
    next = markWatched(next, ev.at) ?? next;
  }
  return next;
}

/** Apply one event. Returns the new state, or null if the event changed nothing. */
export function applyEvent(state: EpisodeState, ev: SyncEvent): EpisodeState | null {
  switch (ev.type) {
    case "progress":
      return applyProgress(state, ev);
    case "watched":
      return markWatched(state, ev.at);
    case "unwatched":
      return markUnwatched(state, ev.at);
  }
}

/** Fold a batch of events in the order given. Returns the final state. */
export function applyEvents(state: EpisodeState, events: SyncEvent[]): EpisodeState {
  let current = state;
  for (const ev of events) current = applyEvent(current, ev) ?? current;
  return current;
}

// ---------------------------------------------------------------------------
// Event parsing. Unknown fields are ignored (forward compatibility); unknown
// event *types* are rejected, because silently dropping a state change the client
// believes landed is worse than a visible failure.
// ---------------------------------------------------------------------------

export type ParseResult<T> = { ok: true; value: T } | { ok: false; detail: string };

function isMs(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

export function parseSyncEvent(raw: unknown): ParseResult<SyncEvent> {
  if (typeof raw !== "object" || raw === null) return { ok: false, detail: "event must be an object" };
  const ev = raw as Record<string, unknown>;
  if (!isEpisodeId(ev.episodeId)) {
    return { ok: false, detail: "episodeId must be 64 lowercase hex characters" };
  }
  if (!isMs(ev.at)) return { ok: false, detail: "at must be a non-negative integer (epoch ms)" };

  switch (ev.type) {
    case "progress": {
      if (!isMs(ev.positionMs)) {
        return { ok: false, detail: "progress.positionMs must be a non-negative integer" };
      }
      if (!isMs(ev.durationMs)) {
        return { ok: false, detail: "progress.durationMs must be a non-negative integer" };
      }
      if (typeof ev.deviceId !== "string" || ev.deviceId.length === 0) {
        return { ok: false, detail: "progress.deviceId must be a non-empty string" };
      }
      return {
        ok: true,
        value: {
          type: "progress",
          episodeId: ev.episodeId,
          positionMs: ev.positionMs,
          durationMs: ev.durationMs,
          at: ev.at,
          deviceId: ev.deviceId,
        },
      };
    }
    case "watched":
    case "unwatched": {
      const deviceId = typeof ev.deviceId === "string" ? ev.deviceId : undefined;
      return { ok: true, value: { type: ev.type, episodeId: ev.episodeId, at: ev.at, deviceId } };
    }
    default:
      return { ok: false, detail: `unknown event type: ${JSON.stringify(ev.type)}` };
  }
}
