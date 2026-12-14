/** Wire types shared by server, agent and (by hand-mirroring) the Android app. */

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

/**
 * Artwork references.
 *
 * These are **artwork ids** — `sha256` of the stored JPEG bytes — not paths. The bytes
 * live on the server so the library is browsable with the PC off, and the hash makes
 * them immutable, dedupable and cacheable for ever. See `artwork.ts`.
 */
export interface ArtworkRefs {
  /** Season poster, 2:3. Shared by every episode of the season. */
  poster?: string;
  /** Season thumb, 16:9. */
  thumb?: string;
  /** Episode-specific still, 16:9. */
  still?: string;
}

export type MediaType = "series" | "movie";

export interface CatalogEpisode {
  id: string;
  show: string;
  /** Distinguishes episodic series from standalone movies or movie franchises. */
  mediaType: MediaType;
  season: number;
  episode: number;
  title: string;
  sizeBytes: number;
  durationMs: number | null;
  /** Path relative to the library root. Informational only — never an identity. */
  relPath: string;
  artwork: ArtworkRefs;
  /** The bytes exist on the PC right now. Says nothing about reachability. */
  availableOnPc: boolean;
  removedAt: number | null;
  updatedAt: number;
}

/** What the agent sends to POST /catalog/episodes. */
export type CatalogEpisodeInput = Omit<
  CatalogEpisode,
  "removedAt" | "updatedAt" | "availableOnPc" | "mediaType"
> & {
  mediaType?: MediaType;
  availableOnPc?: boolean;
};

export interface CatalogRegisterRequest {
  episodes: CatalogEpisodeInput[];
}

export interface CatalogRegisterResponse {
  upserted: number;
  unchanged: number;
}

export interface CatalogRemovedRequest {
  episodeIds: string[];
}

export interface CatalogRemovedResponse {
  removed: number;
  unknown: string[];
}

// ---------------------------------------------------------------------------
// State + sync
// ---------------------------------------------------------------------------

export interface EpisodeState {
  episodeId: string;
  positionMs: number;
  durationMs: number;
  /** `at` of the newest progress event applied; -1 when no progress event ever has. */
  at: number;
  watched: boolean;
  /** `at` of the newest watched/unwatched event applied. */
  watchedAt: number | null;
}

export interface ProgressEvent {
  type: "progress";
  episodeId: string;
  positionMs: number;
  durationMs: number;
  at: number;
  deviceId: string;
}

export interface WatchedEvent {
  type: "watched";
  episodeId: string;
  at: number;
  deviceId?: string;
}

export interface UnwatchedEvent {
  type: "unwatched";
  episodeId: string;
  at: number;
  deviceId?: string;
}

export type SyncEvent = ProgressEvent | WatchedEvent | UnwatchedEvent;
export type SyncEventType = SyncEvent["type"];

export interface PlaybackPreferences {
  speed: number;
  audioLang: string | null;
  subtitleLang: string | null;
  subtitlesEnabled: boolean | null;
  updatedAt: number;
}

export interface SyncRequest {
  deviceId: string;
  /** Opaque. "0" means "send me everything". */
  cursor: string;
  events: SyncEvent[];
  /** Legacy global playback preferences (LWW by updatedAt). */
  preferences?: PlaybackPreferences;
  /** Per-series cross-device playback preferences (LWW by updatedAt per show). */
  showPreferences?: Record<string, PlaybackPreferences>;
}

export type SyncChange =
  | { seq: number; kind: "state"; episodeId: string; state: EpisodeState }
  | { seq: number; kind: "catalog"; episodeId: string; episode: CatalogEpisode }
  | { seq: number; kind: "removed"; episodeId: string };

export interface SyncResponse {
  cursor: string;
  serverTime: number;
  changes: SyncChange[];
  /**
   * More changes are waiting past `cursor`: call again straight away.
   *
   * A full catch-up used to be one unbounded response. On Vercel a function response
   * is capped at 4.5 MB, so the feed is paged and the client loops until this is false.
   * The cursor was already "the last seq you saw", so paging needed no new concept.
   */
  hasMore: boolean;
  /** Latest merged global playback preferences, if any. */
  preferences?: PlaybackPreferences;
  /** Latest merged per-series playback preferences across devices. */
  showPreferences?: Record<string, PlaybackPreferences>;
}

export interface HealthResponse {
  ok: true;
  service: string;
  version: string;
  time: number;
  /** Which storage backend answered. Useful when a deploy points at the wrong DB. */
  storage?: string;
}

export interface ApiError {
  error: string;
  detail?: string;
}

// ---------------------------------------------------------------------------
// Limits
//
// A public endpoint needs a ceiling on everything, and Vercel caps both the request
// body and the response at 4.5 MB, so these are correctness bounds rather than taste.
// ---------------------------------------------------------------------------

/** Events in one push. A month of aggressive offline watching is far under this. */
export const MAX_EVENTS_PER_SYNC = 5000;

/** Changes in one sync response. The client loops on `hasMore`. */
export const MAX_CHANGES_PER_SYNC = 500;

/** Episodes in one catalog register call. The agent chunks a big scan. */
export const MAX_EPISODES_PER_REGISTER = 500;

/** Episode ids in one removal call. */
export const MAX_REMOVED_PER_CALL = 2000;

/** Hard body cap for JSON endpoints, enforced before parsing. */
export const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;

/** Requests per device per minute, across every endpoint. */
export const RATE_LIMIT_PER_MINUTE = 120;
