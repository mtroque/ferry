/** Wire types shared by server, agent and (by hand-mirroring) the Android app. */

export type DeviceRole = "device" | "agent";

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

export interface ArtworkRefs {
  /** Library-relative path to the season poster, if one exists. */
  poster?: string;
  /** Library-relative path to the season thumb, if one exists. */
  thumb?: string;
  /** Library-relative path to an episode-specific still, if one exists. */
  still?: string;
}

export interface CatalogEpisode {
  id: string;
  show: string;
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
  "removedAt" | "updatedAt" | "availableOnPc"
> & {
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

export interface CatalogResponse {
  episodes: CatalogEpisode[];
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

export interface SyncRequest {
  deviceId: string;
  /** Opaque. "0" means "send me everything". */
  cursor: string;
  events: SyncEvent[];
}

export type SyncChange =
  | { seq: number; kind: "state"; episodeId: string; state: EpisodeState }
  | { seq: number; kind: "catalog"; episodeId: string; episode: CatalogEpisode }
  | { seq: number; kind: "removed"; episodeId: string };

export interface SyncResponse {
  cursor: string;
  serverTime: number;
  changes: SyncChange[];
}

export interface StateResponse {
  states: EpisodeState[];
}

export interface HealthResponse {
  ok: true;
  service: string;
  version: string;
  time: number;
}

export interface ApiError {
  error: string;
  detail?: string;
}

export const MAX_EVENTS_PER_SYNC = 5000;
