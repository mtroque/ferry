/**
 * Request payload validators for the HTTP API.
 *
 * Kept separate from route registration in `app.ts` so payload schemas are easy to
 * audit and test in isolation.
 */
import {
  isArtworkId,
  isEpisodeId,
  type CatalogEpisodeInput,
  type PlaybackPreferences,
} from "./shared.js";

export type Parsed<T> = { ok: true; value: T } | { ok: false; detail: string };

export function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw);
}

export function parsePlaybackPreferences(raw: unknown): Parsed<PlaybackPreferences> {
  if (!isPlainObject(raw)) return { ok: false, detail: "must be an object" };
  const o = raw;
  if (typeof o.speed !== "number" || !Number.isFinite(o.speed) || o.speed < 0.25 || o.speed > 4.0) {
    return { ok: false, detail: "speed must be a number in 0.25..4.0" };
  }
  if (o.audioLang !== null && o.audioLang !== undefined && (typeof o.audioLang !== "string" || o.audioLang.length > 32)) {
    return { ok: false, detail: "audioLang must be a string (<=32 chars) or null" };
  }
  if (o.subtitleLang !== null && o.subtitleLang !== undefined && (typeof o.subtitleLang !== "string" || o.subtitleLang.length > 32)) {
    return { ok: false, detail: "subtitleLang must be a string (<=32 chars) or null" };
  }
  if (o.subtitlesEnabled !== null && o.subtitlesEnabled !== undefined && typeof o.subtitlesEnabled !== "boolean") {
    return { ok: false, detail: "subtitlesEnabled must be a boolean or null" };
  }
  if (typeof o.updatedAt !== "number" || !Number.isSafeInteger(o.updatedAt) || o.updatedAt < 0) {
    return { ok: false, detail: "updatedAt must be a non-negative integer" };
  }
  return {
    ok: true,
    value: {
      speed: o.speed,
      audioLang: typeof o.audioLang === "string" && o.audioLang.trim().length > 0 ? o.audioLang.trim() : null,
      subtitleLang: typeof o.subtitleLang === "string" && o.subtitleLang.trim().length > 0 ? o.subtitleLang.trim() : null,
      subtitlesEnabled: typeof o.subtitlesEnabled === "boolean" ? o.subtitlesEnabled : null,
      updatedAt: o.updatedAt,
    },
  };
}

export function parseShowPlaybackPreferences(
  raw: unknown,
): Parsed<Record<string, PlaybackPreferences>> {
  if (!isPlainObject(raw)) {
    return { ok: false, detail: "showPreferences must be an object" };
  }
  const entries = Object.entries(raw);
  if (entries.length > 500) {
    return { ok: false, detail: "at most 500 shows in showPreferences" };
  }
  const out: Record<string, PlaybackPreferences> = {};
  for (const [show, value] of entries) {
    if (show.length === 0 || show.length > 200) {
      return { ok: false, detail: "show key must be 1..200 chars" };
    }
    const parsed = parsePlaybackPreferences(value);
    if (!parsed.ok) {
      return { ok: false, detail: `showPreferences[${show}]: ${parsed.detail}` };
    }
    out[show] = parsed.value;
  }
  return { ok: true, value: out };
}

export function parseCatalogEpisode(raw: unknown): Parsed<CatalogEpisodeInput> {
  if (!isPlainObject(raw)) return { ok: false, detail: "must be an object" };
  const o = raw;
  if (!isEpisodeId(o.id)) return { ok: false, detail: "id must be 64 lowercase hex chars" };
  if (typeof o.show !== "string" || o.show.length === 0 || o.show.length > 200) {
    return { ok: false, detail: "show must be a non-empty string under 200 chars" };
  }
  if (!Number.isInteger(o.season) || (o.season as number) < 0 || (o.season as number) > 10_000) {
    return { ok: false, detail: "season must be an integer in 0..10000" };
  }
  if (!Number.isInteger(o.episode) || (o.episode as number) < 0 || (o.episode as number) > 100_000) {
    return { ok: false, detail: "episode must be an integer in 0..100000" };
  }
  if (typeof o.title !== "string" || o.title.length === 0 || o.title.length > 500) {
    return { ok: false, detail: "title must be a non-empty string under 500 chars" };
  }
  if (!Number.isSafeInteger(o.sizeBytes) || (o.sizeBytes as number) < 0) {
    return { ok: false, detail: "sizeBytes must be a non-negative integer" };
  }
  if (
    o.durationMs !== null &&
    o.durationMs !== undefined &&
    (!Number.isSafeInteger(o.durationMs) || (o.durationMs as number) < 0)
  ) {
    return { ok: false, detail: "durationMs must be a non-negative integer or null" };
  }
  if (typeof o.relPath !== "string" || o.relPath.length === 0 || o.relPath.length > 1024) {
    return { ok: false, detail: "relPath must be a non-empty string under 1024 chars" };
  }

  // Artwork references are content hashes now, so they are validated as such rather
  // than accepted as free-form strings.
  const artwork: CatalogEpisodeInput["artwork"] = {};
  if (o.artwork !== undefined) {
    if (!isPlainObject(o.artwork)) {
      return { ok: false, detail: "artwork must be an object" };
    }
    for (const kind of ["poster", "thumb", "still"] as const) {
      const value = o.artwork[kind];
      if (value === undefined || value === null) continue;
      if (!isArtworkId(value)) {
        return { ok: false, detail: `artwork.${kind} must be a sha256 artwork id` };
      }
      artwork[kind] = value;
    }
  }

  if (o.mediaType !== undefined && o.mediaType !== "series" && o.mediaType !== "movie") {
    return { ok: false, detail: 'mediaType must be "series" or "movie"' };
  }
  if (o.availableOnPc !== undefined && typeof o.availableOnPc !== "boolean") {
    return { ok: false, detail: "availableOnPc must be a boolean" };
  }

  return {
    ok: true,
    value: {
      id: o.id,
      show: o.show,
      ...(o.mediaType !== undefined ? { mediaType: o.mediaType } : {}),
      season: o.season as number,
      episode: o.episode as number,
      title: o.title,
      sizeBytes: o.sizeBytes as number,
      durationMs: (o.durationMs as number | null | undefined) ?? null,
      relPath: o.relPath,
      artwork,
      ...(o.availableOnPc !== undefined ? { availableOnPc: o.availableOnPc } : {}),
    },
  };
}
