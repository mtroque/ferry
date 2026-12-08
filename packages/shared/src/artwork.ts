/**
 * Artwork in the cloud, content-addressed.
 *
 * The library has to be browsable with the PC off, so posters and thumbs live on the
 * server rather than only on the PC. They are keyed by `sha256` of the exact JPEG bytes,
 * which buys three things for one decision:
 *
 *   * **Dedupe.** A season poster is shared by all 24 episodes of that season, so it is
 *     stored and transferred once, not 24 times.
 *   * **A cheap "do I need to upload this?" check.** The agent asks the server which of
 *     a list of hashes it is missing and uploads only those.
 *   * **Immutable caching.** The bytes for a hash can never change, so a device caches
 *     them for ever and never revalidates.
 *
 * Artwork is small by construction. Vercel caps a function request *and* response at
 * 4.5 MB, so the budgets below are not style preferences — a blob over the hard cap is
 * rejected by the server rather than truncated.
 */

export type ArtworkKind = "poster" | "thumb" | "still";

export const ARTWORK_KINDS: readonly ArtworkKind[] = ["poster", "thumb", "still"];

export function isArtworkKind(value: unknown): value is ArtworkKind {
  return value === "poster" || value === "thumb" || value === "still";
}

export interface ArtworkBudget {
  width: number;
  height: number;
  /** What the agent aims for when it compresses. */
  targetBytes: number;
  /** JPEG quality to start from; the agent steps down until it meets the target. */
  quality: number;
}

export const ARTWORK_BUDGETS: Record<ArtworkKind, ArtworkBudget> = {
  // 2:3, the poster aspect every media app expects.
  poster: { width: 600, height: 900, targetBytes: 120 * 1024, quality: 82 },
  // 16:9 for the list rows and the list-detail header on the tablet.
  thumb: { width: 480, height: 270, targetBytes: 48 * 1024, quality: 80 },
  still: { width: 480, height: 270, targetBytes: 48 * 1024, quality: 80 },
};

/**
 * Hard per-blob ceiling, enforced server-side. Well under Vercel's 4.5 MB request cap
 * so a single upload can never be the thing that fails.
 */
export const ARTWORK_MAX_BYTES = 256 * 1024;

/**
 * Soft whole-library budget, reported by `GET /artwork/stats`.
 *
 * 4000 episodes of mixed shows is roughly 200 season posters plus 200 thumbs; at the
 * budgets above that is about 34 MB, so this leaves an order of magnitude of headroom
 * inside Turso's 5 GB free tier.
 */
export const ARTWORK_LIBRARY_BUDGET_BYTES = 512 * 1024 * 1024;

export const ARTWORK_CONTENT_TYPE = "image/jpeg";

/** Artwork ids are sha256 hex, same shape as an episode id but a different namespace. */
export const ARTWORK_ID_PATTERN = /^[0-9a-f]{64}$/;

export function isArtworkId(value: unknown): value is string {
  return typeof value === "string" && ARTWORK_ID_PATTERN.test(value);
}

/**
 * Which artwork hashes the server does not have yet.
 *
 * Asked before uploading, so a re-run of `maintain` that changed nothing uploads
 * nothing.
 */
export interface ArtworkMissingRequest {
  ids: string[];
}

export interface ArtworkMissingResponse {
  missing: string[];
}

export interface ArtworkStatsResponse {
  count: number;
  bytes: number;
  budgetBytes: number;
}

export const MAX_ARTWORK_IDS_PER_QUERY = 1000;
