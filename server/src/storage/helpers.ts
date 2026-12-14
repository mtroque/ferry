/**
 * Shared SQL batching, row mapping, and preference helpers for `FerryStore`.
 *
 * Keeps `store.ts` focused on domain transactions rather than repeating chunked
 * `IN (...)` loops and JSON preference serialization across every method.
 */
import type {
  ArtworkRefs,
  CatalogEpisode,
  Device,
  DeviceRole,
  EpisodeState,
  MediaType,
  PlaybackPreferences,
} from "../shared.js";
import {
  asInt,
  asNullableInt,
  asText,
  type DbExecutor,
  type DbRow,
  type DbValue,
} from "./driver.js";

export type ChangeKind = "state" | "catalog" | "removed";

/** SQLite's parameter ceiling is far higher, but a short IN list keeps URLs sane. */
export const CHUNK = 200;

export function chunk<T>(items: T[], size = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function placeholders(count: number): string {
  return new Array(count).fill("?").join(", ");
}

/** Batched `SELECT <columns> FROM <table> WHERE <idCol> IN (...)` mapped by key. */
export async function queryByIds<T>(
  exec: DbExecutor,
  table: string,
  idColumn: string,
  ids: string[],
  mapRow: (row: DbRow) => [string, T],
  columns = "*",
): Promise<Map<string, T>> {
  const out = new Map<string, T>();
  for (const batch of chunk(ids)) {
    const result = await exec.execute(
      `SELECT ${columns} FROM ${table} WHERE ${idColumn} IN (${placeholders(batch.length)})`,
      batch,
    );
    for (const row of result.rows) {
      const [key, value] = mapRow(row);
      out.set(key, value);
    }
  }
  return out;
}

export function appendChange(
  exec: DbExecutor,
  kind: ChangeKind,
  episodeId: string,
  at: number,
): Promise<unknown> {
  return exec.execute("INSERT INTO changes (kind, episode_id, at) VALUES (?, ?, ?)", [
    kind,
    episodeId,
    at,
  ]);
}

export function toState(row: DbRow): EpisodeState {
  return {
    episodeId: asText(row.episode_id),
    positionMs: asInt(row.position_ms),
    durationMs: asInt(row.duration_ms),
    at: asInt(row.at),
    watched: asInt(row.watched) !== 0,
    watchedAt: asNullableInt(row.watched_at),
  };
}

function parseArtwork(raw: DbValue | undefined): ArtworkRefs {
  try {
    const parsed = JSON.parse(asText(raw) || "{}");
    return typeof parsed === "object" && parsed !== null ? (parsed as ArtworkRefs) : {};
  } catch {
    // A corrupt artwork column must not take down a catalog read.
    return {};
  }
}

export function toEpisode(row: DbRow): CatalogEpisode {
  const rawType = row.media_type !== undefined && row.media_type !== null ? asText(row.media_type) : "series";
  const mediaType: MediaType = rawType === "movie" ? "movie" : "series";
  return {
    id: asText(row.id),
    show: asText(row.show),
    mediaType,
    season: asInt(row.season),
    episode: asInt(row.episode),
    title: asText(row.title),
    sizeBytes: asInt(row.size_bytes),
    durationMs: asNullableInt(row.duration_ms),
    relPath: asText(row.rel_path),
    artwork: parseArtwork(row.artwork),
    availableOnPc: asInt(row.available_on_pc) !== 0,
    removedAt: asNullableInt(row.removed_at),
    updatedAt: asInt(row.updated_at),
  };
}

export function toDevice(row: DbRow): Device {
  return {
    id: asText(row.id),
    name: asText(row.name),
    role: asText(row.role) as DeviceRole,
    createdAt: asInt(row.created_at),
    lastSeenAt: asNullableInt(row.last_seen_at),
    revokedAt: asNullableInt(row.revoked_at),
  };
}

export function parsePreferenceRow(row: DbRow): PlaybackPreferences | null {
  try {
    const parsed = JSON.parse(asText(row.value)) as Omit<PlaybackPreferences, "updatedAt">;
    return {
      speed: typeof parsed.speed === "number" ? parsed.speed : 1.0,
      audioLang: typeof parsed.audioLang === "string" ? parsed.audioLang : null,
      subtitleLang: typeof parsed.subtitleLang === "string" ? parsed.subtitleLang : null,
      subtitlesEnabled:
        typeof parsed.subtitlesEnabled === "boolean" ? parsed.subtitlesEnabled : null,
      updatedAt: asInt(row.updated_at),
    };
  } catch {
    return null;
  }
}

export async function upsertPreferenceRow(
  exec: DbExecutor,
  key: string,
  pref: PlaybackPreferences,
): Promise<void> {
  const payload = JSON.stringify({
    speed: pref.speed,
    audioLang: pref.audioLang,
    subtitleLang: pref.subtitleLang,
    subtitlesEnabled: pref.subtitlesEnabled,
  });
  await exec.execute(
    `INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [key, payload, pref.updatedAt],
  );
}
