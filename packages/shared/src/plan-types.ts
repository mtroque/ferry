/**
 * Wire types and JSON Schema for the maintenance plan produced by `claude -p`.
 *
 * The JSON Schema is handed to `claude -p --json-schema` so the CLI validates structure
 * itself. Its verdict is never trusted on its own; `parsePlan` and `validatePlan`
 * re-check everything deterministically.
 */
import type { MaintenanceMode } from "./inventory.js";

export const SKIP_REASONS = [
  "unknown",
  "probe_failed",
  "crc_mismatch",
  "out_of_scope",
  "duplicate_unselected",
  "other",
] as const;
export type SkipReason = (typeof SKIP_REASONS)[number];

export interface PlannedEpisode {
  /** Must be one of the inventory file paths, verbatim. */
  sourcePath: string;
  episodeId: string;
  season: number;
  episode: number;
  /** Exact title, goes in the NFO. May contain ":" and quotes. */
  title: string;
  /** Sanitized title for the filename. Must already be sanitized. */
  filenameTitle: string;
  /** `tmdb` mode only. The agent fetches the actual metadata; Claude only matches. */
  tmdb?: {
    episodeNumber?: number;
    seasonNumber?: number;
    tmdbEpisodeId?: number;
    confident: boolean;
    note?: string;
  };
}

export interface SkippedFile {
  path: string;
  reason: SkipReason;
  detail: string;
  sizeBytes?: number;
  /** For `duplicate_unselected`: the path that was selected instead. */
  duplicateOf?: string;
}

export interface PlannedSeasonArtwork {
  season: number;
  seasonTitle: string;
  seasonDescription: string;
  /** Scratch-relative candidate frame paths, from the inventory. "" if none exist. */
  posterFrame: string;
  thumbFrame: string;
}

export interface Plan {
  runId: string;
  show: string;
  mode: MaintenanceMode;
  episodes: PlannedEpisode[];
  skipped: SkippedFile[];
  seasons: PlannedSeasonArtwork[];
  warnings: string[];
}

export interface PlannedTarget {
  episodeId: string;
  sourcePath: string;
  season: number;
  episode: number;
  title: string;
  filenameTitle: string;
  /** Library-relative destination for the video. */
  relPath: string;
  /** Library-relative destination for the episode NFO. */
  nfoRelPath: string;
}

export interface PlanViolation {
  rule: string;
  detail: string;
  path?: string;
}

export type PlanValidation =
  | { ok: true; plan: Plan; targets: PlannedTarget[]; seasonDirs: string[] }
  | { ok: false; violations: PlanViolation[] };

export const PLAN_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["runId", "show", "mode", "episodes", "skipped", "seasons", "warnings"],
  properties: {
    runId: { type: "string", minLength: 1 },
    show: { type: "string", minLength: 1 },
    mode: { type: "string", enum: ["local", "tmdb"] },
    episodes: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["sourcePath", "episodeId", "season", "episode", "title", "filenameTitle"],
        properties: {
          sourcePath: { type: "string", minLength: 1 },
          episodeId: { type: "string", pattern: "^[0-9a-f]{64}$" },
          season: { type: "integer", minimum: 0 },
          episode: { type: "integer", minimum: 0 },
          title: { type: "string", minLength: 1 },
          filenameTitle: { type: "string", minLength: 1 },
          tmdb: {
            type: "object",
            additionalProperties: false,
            required: ["confident"],
            properties: {
              episodeNumber: { type: "integer" },
              seasonNumber: { type: "integer" },
              tmdbEpisodeId: { type: "integer" },
              confident: { type: "boolean" },
              note: { type: "string" },
            },
          },
        },
      },
    },
    skipped: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "reason", "detail"],
        properties: {
          path: { type: "string", minLength: 1 },
          reason: { type: "string", enum: [...SKIP_REASONS] },
          detail: { type: "string" },
          sizeBytes: { type: "integer", minimum: 0 },
          duplicateOf: { type: "string" },
        },
      },
    },
    seasons: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["season", "seasonTitle", "seasonDescription", "posterFrame", "thumbFrame"],
        properties: {
          season: { type: "integer", minimum: 0 },
          seasonTitle: { type: "string", minLength: 1 },
          seasonDescription: { type: "string" },
          posterFrame: { type: "string" },
          thumbFrame: { type: "string" },
        },
      },
    },
    warnings: { type: "array", items: { type: "string" } },
  },
} as const;
