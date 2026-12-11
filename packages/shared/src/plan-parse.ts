/**
 * Shape-only structural parser for maintenance plans.
 *
 * Unknown keys are rejected rather than ignored: the plan vocabulary is the complete
 * set of actions the executor can take, and an unrecognised verb must never be silently
 * dropped. Semantic rules live in `plan.ts` (`validatePlan`).
 */
import type { MaintenanceMode } from "./inventory.js";
import { isEpisodeId } from "./episode-id.js";
import {
  SKIP_REASONS,
  type Plan,
  type PlannedEpisode,
  type PlannedSeasonArtwork,
  type PlanViolation,
  type SkipReason,
  type SkippedFile,
} from "./plan-types.js";

type Rec = Record<string, unknown>;

function isRec(v: unknown): v is Rec {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function isInt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v);
}
function isStr(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

const PLAN_KEYS = new Set(["runId", "show", "mode", "episodes", "skipped", "seasons", "warnings"]);
const EPISODE_KEYS = new Set([
  "sourcePath", "episodeId", "season", "episode", "title", "filenameTitle", "tmdb",
]);
const TMDB_KEYS = new Set(["confident", "seasonNumber", "episodeNumber", "tmdbEpisodeId", "note"]);
const SKIPPED_KEYS = new Set(["path", "reason", "detail", "sizeBytes", "duplicateOf"]);
const SEASON_KEYS = new Set([
  "season", "seasonTitle", "seasonDescription", "posterFrame", "thumbFrame",
]);

function rejectExtraKeys(obj: Rec, allowed: Set<string>, where: string, out: PlanViolation[]) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      out.push({ rule: "unknown_field", detail: `${where}: unexpected field ${JSON.stringify(key)}` });
    }
  }
}

/** Shape-only validation. Semantics are `validatePlan`'s job. */
export function parsePlan(raw: unknown): { ok: true; plan: Plan } | { ok: false; violations: PlanViolation[] } {
  const v: PlanViolation[] = [];
  if (!isRec(raw)) return { ok: false, violations: [{ rule: "schema", detail: "plan must be a JSON object" }] };
  rejectExtraKeys(raw, PLAN_KEYS, "plan", v);

  if (!isStr(raw.runId)) v.push({ rule: "schema", detail: "plan.runId must be a non-empty string" });
  if (!isStr(raw.show)) v.push({ rule: "schema", detail: "plan.show must be a non-empty string" });
  if (raw.mode !== "local" && raw.mode !== "tmdb") {
    v.push({ rule: "schema", detail: 'plan.mode must be "local" or "tmdb"' });
  }
  for (const key of ["episodes", "skipped", "seasons", "warnings"] as const) {
    if (!Array.isArray(raw[key])) v.push({ rule: "schema", detail: `plan.${key} must be an array` });
  }
  if (v.length > 0) return { ok: false, violations: v };

  const episodes: PlannedEpisode[] = [];
  for (const [i, item] of (raw.episodes as unknown[]).entries()) {
    const where = `plan.episodes[${i}]`;
    if (!isRec(item)) {
      v.push({ rule: "schema", detail: `${where} must be an object` });
      continue;
    }
    rejectExtraKeys(item, EPISODE_KEYS, where, v);
    if (!isStr(item.sourcePath)) v.push({ rule: "schema", detail: `${where}.sourcePath must be a non-empty string` });
    if (!isEpisodeId(item.episodeId)) v.push({ rule: "schema", detail: `${where}.episodeId must be 64 lowercase hex chars` });
    if (!isInt(item.season) || item.season < 0) v.push({ rule: "schema", detail: `${where}.season must be a non-negative integer` });
    if (!isInt(item.episode) || item.episode < 0) v.push({ rule: "schema", detail: `${where}.episode must be a non-negative integer` });
    if (!isStr(item.title)) v.push({ rule: "schema", detail: `${where}.title must be a non-empty string` });
    if (!isStr(item.filenameTitle)) v.push({ rule: "schema", detail: `${where}.filenameTitle must be a non-empty string` });
    let tmdb: PlannedEpisode["tmdb"];
    if (item.tmdb !== undefined) {
      if (!isRec(item.tmdb) || typeof item.tmdb.confident !== "boolean") {
        v.push({ rule: "schema", detail: `${where}.tmdb must be an object with a boolean "confident"` });
      } else {
        rejectExtraKeys(item.tmdb, TMDB_KEYS, `${where}.tmdb`, v);
        if (item.tmdb.seasonNumber !== undefined && (!isInt(item.tmdb.seasonNumber) || item.tmdb.seasonNumber < 0)) {
          v.push({ rule: "schema", detail: `${where}.tmdb.seasonNumber must be a non-negative integer` });
        }
        if (item.tmdb.episodeNumber !== undefined && (!isInt(item.tmdb.episodeNumber) || item.tmdb.episodeNumber < 0)) {
          v.push({ rule: "schema", detail: `${where}.tmdb.episodeNumber must be a non-negative integer` });
        }
        if (item.tmdb.tmdbEpisodeId !== undefined && (!isInt(item.tmdb.tmdbEpisodeId) || item.tmdb.tmdbEpisodeId < 0)) {
          v.push({ rule: "schema", detail: `${where}.tmdb.tmdbEpisodeId must be a non-negative integer` });
        }
        if (item.tmdb.note !== undefined && typeof item.tmdb.note !== "string") {
          v.push({ rule: "schema", detail: `${where}.tmdb.note must be a string` });
        }
        if (v.length === 0) {
          tmdb = {
            confident: item.tmdb.confident,
            ...(item.tmdb.seasonNumber !== undefined ? { seasonNumber: item.tmdb.seasonNumber as number } : {}),
            ...(item.tmdb.episodeNumber !== undefined ? { episodeNumber: item.tmdb.episodeNumber as number } : {}),
            ...(item.tmdb.tmdbEpisodeId !== undefined ? { tmdbEpisodeId: item.tmdb.tmdbEpisodeId as number } : {}),
            ...(item.tmdb.note !== undefined ? { note: item.tmdb.note as string } : {}),
          };
        }
      }
    }
    if (v.length === 0) {
      episodes.push({
        sourcePath: item.sourcePath as string,
        episodeId: item.episodeId as string,
        season: item.season as number,
        episode: item.episode as number,
        title: item.title as string,
        filenameTitle: item.filenameTitle as string,
        ...(tmdb ? { tmdb } : {}),
      });
    }
  }

  const skipped: SkippedFile[] = [];
  for (const [i, item] of (raw.skipped as unknown[]).entries()) {
    const where = `plan.skipped[${i}]`;
    if (!isRec(item)) {
      v.push({ rule: "schema", detail: `${where} must be an object` });
      continue;
    }
    rejectExtraKeys(item, SKIPPED_KEYS, where, v);
    if (!isStr(item.path)) v.push({ rule: "schema", detail: `${where}.path must be a non-empty string` });
    if (!SKIP_REASONS.includes(item.reason as SkipReason)) {
      v.push({ rule: "schema", detail: `${where}.reason must be one of ${SKIP_REASONS.join(", ")}` });
    }
    if (typeof item.detail !== "string") v.push({ rule: "schema", detail: `${where}.detail must be a string` });
    if (item.sizeBytes !== undefined && (!isInt(item.sizeBytes) || item.sizeBytes < 0)) {
      v.push({ rule: "schema", detail: `${where}.sizeBytes must be a non-negative integer` });
    }
    if (item.duplicateOf !== undefined && !isStr(item.duplicateOf)) {
      v.push({ rule: "schema", detail: `${where}.duplicateOf must be a non-empty string` });
    }
    if (v.length === 0) {
      skipped.push({
        path: item.path as string,
        reason: item.reason as SkipReason,
        detail: item.detail as string,
        ...(item.sizeBytes !== undefined ? { sizeBytes: item.sizeBytes as number } : {}),
        ...(item.duplicateOf !== undefined ? { duplicateOf: item.duplicateOf as string } : {}),
      });
    }
  }

  const seasons: PlannedSeasonArtwork[] = [];
  for (const [i, item] of (raw.seasons as unknown[]).entries()) {
    const where = `plan.seasons[${i}]`;
    if (!isRec(item)) {
      v.push({ rule: "schema", detail: `${where} must be an object` });
      continue;
    }
    rejectExtraKeys(item, SEASON_KEYS, where, v);
    if (!isInt(item.season) || item.season < 0) v.push({ rule: "schema", detail: `${where}.season must be a non-negative integer` });
    if (!isStr(item.seasonTitle)) v.push({ rule: "schema", detail: `${where}.seasonTitle must be a non-empty string` });
    if (typeof item.seasonDescription !== "string") v.push({ rule: "schema", detail: `${where}.seasonDescription must be a string` });
    if (typeof item.posterFrame !== "string") v.push({ rule: "schema", detail: `${where}.posterFrame must be a string` });
    if (typeof item.thumbFrame !== "string") v.push({ rule: "schema", detail: `${where}.thumbFrame must be a string` });
    if (v.length === 0) {
      seasons.push({
        season: item.season as number,
        seasonTitle: item.seasonTitle as string,
        seasonDescription: item.seasonDescription as string,
        posterFrame: item.posterFrame as string,
        thumbFrame: item.thumbFrame as string,
      });
    }
  }

  const warnings: string[] = [];
  for (const [i, item] of (raw.warnings as unknown[]).entries()) {
    if (typeof item !== "string") v.push({ rule: "schema", detail: `plan.warnings[${i}] must be a string` });
    else warnings.push(item);
  }

  if (v.length > 0) return { ok: false, violations: v };
  return {
    ok: true,
    plan: {
      runId: raw.runId as string,
      show: raw.show as string,
      mode: raw.mode as MaintenanceMode,
      episodes,
      skipped,
      seasons,
      warnings,
    },
  };
}
