/**
 * The maintenance plan: what Claude returns, and every rule that must hold before the
 * agent is allowed to touch a single file.
 *
 * This module is the reason `maintain` needs no approval step. Claude has judgment and
 * no filesystem access; this validator has filesystem knowledge and no judgment. Any
 * violation aborts the whole run — there is no partial execution, because a plan that
 * is wrong about one file is evidence the classification pass was wrong, not that one
 * file is unlucky.
 */
import type { Inventory, InventoryFile, MaintenanceMode } from "./inventory.js";
import {
  episodeNfoRelPath,
  episodeRelPath,
  extOf,
  isSanitized,
  seasonDirTitleForMode,
  seasonRelDir,
  seasonSidecarRelPaths,
} from "./naming.js";
import { isEpisodeId } from "./episode-id.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// JSON Schema — handed to `claude -p --json-schema` so the CLI validates structure
// itself. Its verdict is never trusted on its own; validatePlan re-checks everything.
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Structural parse
// ---------------------------------------------------------------------------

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
      // Unknown keys are rejected rather than ignored: the plan vocabulary is the
      // complete set of actions the executor can take, and an unrecognised verb is
      // the one thing that must never be silently dropped.
      out.push({ rule: "unknown_field", detail: `${where}: unexpected field ${JSON.stringify(key)}` });
    }
  }
}

/** Shape-only validation. Semantics are validatePlan's job. */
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

// ---------------------------------------------------------------------------
// Substring classification
// ---------------------------------------------------------------------------

const normalize = (s: string) => s.toLowerCase().replace(/[\s._-]+/g, " ").trim();

/**
 * The longest known name that occurs in `text`.
 *
 * "Post-Enies Lobby 01.mkv" contains both "Enies Lobby" and "Post-Enies Lobby"; the
 * longest match is the only correct classification. Returning the longest match is what
 * lets the validator reject a plan that claimed the shorter one.
 */
export function longestKnownNameIn(text: string, knownNames: string[]): string | undefined {
  const haystack = normalize(text);
  let best: string | undefined;
  for (const name of knownNames) {
    const needle = normalize(name);
    if (needle.length === 0 || !haystack.includes(needle)) continue;
    if (best === undefined || needle.length > normalize(best).length) best = name;
  }
  return best;
}

/** True when `claimed` is a proper substring of the name actually present in `text`. */
export function isSubstringClassification(
  text: string,
  claimed: string,
  knownNames: string[],
): boolean {
  const matched = longestKnownNameIn(text, knownNames);
  if (!matched) return false;
  const a = normalize(matched);
  const b = normalize(claimed);
  return a !== b && a.includes(b);
}

// ---------------------------------------------------------------------------
// Full validation
// ---------------------------------------------------------------------------

const ONE_PACE_DESCRIPTION = (arc: string) => `One Pace edit of the ${arc} arc.`;

function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

function normalizePosix(p: string): string {
  const posix = toPosix(p);
  const leadingSlash = posix.startsWith("/");
  const parts: string[] = [];
  for (const seg of posix.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop();
      else if (!leadingSlash) parts.push("..");
    } else {
      parts.push(seg);
    }
  }
  return (leadingSlash ? "/" : "") + parts.join("/");
}

/** True when `child` is inside `root` (prefix check on normalised, posix-ised paths). */
export function isInsideRoot(child: string, root: string): boolean {
  const c = normalizePosix(child);
  const r = normalizePosix(root).replace(/\/+$/, "");
  if (r.length === 0) return false;
  return c === r || c.startsWith(`${r}/`);
}

/**
 * The season-folder title this plan's season is filed under, or undefined for the bare
 * `Season NN` form. Called from the three places that build a season path, so the
 * validator cannot compute a target the executor would not write.
 */
function seasonDirTitle(
  plan: Plan,
  season: number,
  titles: Map<number, string>,
): string | undefined {
  return seasonDirTitleForMode(plan.mode, titles.get(season));
}

export function validatePlan(raw: unknown, inv: Inventory): PlanValidation {
  const parsed = parsePlan(raw);
  if (!parsed.ok) return parsed;
  const plan = parsed.plan;
  const v: PlanViolation[] = [];
  const push = (rule: string, detail: string, path?: string) => v.push({ rule, detail, ...(path ? { path } : {}) });

  // --- the plan must be about this run ------------------------------------
  if (plan.runId !== inv.runId) {
    push("run_mismatch", `plan.runId ${plan.runId} does not match inventory runId ${inv.runId}`);
  }
  if (plan.show !== inv.show.name) {
    push("show_mismatch", `plan.show ${JSON.stringify(plan.show)} does not match inventory show ${JSON.stringify(inv.show.name)}`);
  }
  if (plan.mode !== inv.mode) {
    push("mode_mismatch", `plan.mode ${plan.mode} does not match inventory mode ${inv.mode}`);
  }
  // A show name that is a substring of a longer known show is ambiguous, not a match.
  if (isSubstringClassification(inv.show.name, plan.show, inv.knownNames)) {
    push("substring_classification", `plan.show ${JSON.stringify(plan.show)} is a substring of the known name ${JSON.stringify(longestKnownNameIn(inv.show.name, inv.knownNames))}`);
  }

  // --- index the inventory ------------------------------------------------
  const byPath = new Map<string, InventoryFile>();
  for (const f of inv.files) {
    byPath.set(toPosix(f.path), f);
    byPath.set(toPosix(f.relPath), f);
  }
  const resolve = (p: string) => byPath.get(toPosix(p));
  const accounted = new Set<string>();
  const seasonTitleBySeason = new Map<number, string>();
  for (const s of plan.seasons) {
    if (seasonTitleBySeason.has(s.season)) {
      push("duplicate_season", `seasons[] has duplicate entry for season ${s.season}`);
    }
    seasonTitleBySeason.set(s.season, s.seasonTitle);
  }

  // --- episodes -----------------------------------------------------------
  const targets: PlannedTarget[] = [];
  const seenSource = new Set<string>();
  const seenEpisodeId = new Set<string>();
  const bySeason = new Map<number, number[]>();

  for (const ep of plan.episodes) {
    const where = `${ep.sourcePath}`;
    const file = resolve(ep.sourcePath);
    if (!file) {
      push("unknown_source_file", `planned source is not in the inventory`, where);
      continue;
    }
    accounted.add(file.path);

    if (seenSource.has(file.path)) push("duplicate_source", "the same source file is planned twice", where);
    seenSource.add(file.path);
    if (seenEpisodeId.has(ep.episodeId)) push("duplicate_source", `episode ID ${ep.episodeId} is planned twice`, where);
    seenEpisodeId.add(ep.episodeId);

    if (ep.episodeId !== file.episodeId) {
      push("episode_id_mismatch", `plan says ${ep.episodeId}, inventory measured ${file.episodeId}`, where);
    }

    // The chosen source must be usable. Never silently substitute the other copy.
    if (!file.probe.ok) {
      push("source_unusable", `chosen source failed ffprobe: ${file.probe.error ?? "unknown error"}`, where);
    }
    if (file.crc.match === false) {
      push("source_unusable", `chosen source failed its CRC check (filename ${file.crc.fromFilename}, computed ${file.crc.computed})`, where);
    }

    // Sources may only come from the downloads folder: that is what makes "never move
    // anything out of an existing season folder" structurally true.
    if (!isInsideRoot(file.path, inv.downloadsRoot)) {
      push("path_escape", `source is outside the downloads root ${inv.downloadsRoot}`, where);
    }

    // Season must not already exist. New files may only create a new season.
    if (inv.show.existingSeasons.includes(ep.season)) {
      push("existing_season", `season ${ep.season} already exists; a run may only create a season that does not exist yet`, where);
    }

    if (!isSanitized(ep.filenameTitle)) {
      push("unsanitized_title", `filenameTitle ${JSON.stringify(ep.filenameTitle)} is not sanitized (expected ${JSON.stringify(ep.filenameTitle.trim())} to survive sanitisation unchanged)`, where);
    }

    // Substring classification, per file: the arc name claimed for this episode's
    // season must be the longest known name present in the filename.
    const claimedArc = seasonTitleBySeason.get(ep.season);
    if (claimedArc && isSubstringClassification(file.relPath, claimedArc, inv.knownNames)) {
      push(
        "substring_classification",
        `season ${ep.season} is titled ${JSON.stringify(claimedArc)} but the filename matches the longer known name ${JSON.stringify(longestKnownNameIn(file.relPath, inv.knownNames))}`,
        where,
      );
    }

    const list = bySeason.get(ep.season) ?? [];
    list.push(ep.episode);
    bySeason.set(ep.season, list);

    const ext = extOf(file.path);
    // In local mode the season folder carries the arc name, so the target path depends
    // on the plan's own seasonTitle. Both this and the executor route through
    // `seasonDirNameForMode`, which is what keeps the collision check below honest.
    const dirTitle = seasonDirTitle(plan, ep.season, seasonTitleBySeason);
    const relPath = episodeRelPath(plan.show, ep.season, ep.episode, ep.filenameTitle, ext, dirTitle);
    targets.push({
      episodeId: ep.episodeId,
      sourcePath: file.path,
      season: ep.season,
      episode: ep.episode,
      title: ep.title,
      filenameTitle: ep.filenameTitle,
      relPath,
      nfoRelPath: episodeNfoRelPath(
        plan.show,
        ep.season,
        ep.episode,
        ep.filenameTitle,
        ext,
        dirTitle,
      ),
    });
  }

  // --- gaps and duplicate episode numbers within each new season ----------
  for (const [season, numbers] of bySeason) {
    const sorted = [...numbers].sort((a, b) => a - b);
    const unique = new Set(sorted);
    if (unique.size !== sorted.length) {
      const dupes = sorted.filter((n, i) => i > 0 && n === sorted[i - 1]);
      push("episode_duplicate", `season ${season} has duplicate episode numbers: ${[...new Set(dupes)].join(", ")}`);
    }
    const first = sorted[0];
    const last = sorted[sorted.length - 1];
    if (first !== undefined && last !== undefined && last - first + 1 !== unique.size) {
      const missing: number[] = [];
      for (let n = first; n <= last; n++) if (!unique.has(n)) missing.push(n);
      push("episode_gap", `season ${season} is missing episode(s) ${missing.join(", ")} between ${first} and ${last}`);
    }
  }

  // --- local mode: seasons continue from the highest existing season ------
  if (plan.mode === "local" && bySeason.size > 0) {
    const planned = [...bySeason.keys()].sort((a, b) => a - b);
    const highestExisting = inv.show.existingSeasons.length > 0 ? Math.max(...inv.show.existingSeasons) : 0;
    if (planned[0] !== highestExisting + 1) {
      push("season_not_continuing", `local mode must continue numbering: expected season ${highestExisting + 1}, plan starts at ${planned[0]}`);
    }
    for (let i = 1; i < planned.length; i++) {
      if (planned[i] !== (planned[i - 1] as number) + 1) {
        push("season_not_continuing", `planned seasons are not contiguous: ${planned.join(", ")}`);
        break;
      }
    }
  }

  // --- skipped files ------------------------------------------------------
  for (const sk of plan.skipped) {
    const file = resolve(sk.path);
    if (!file) {
      push("unknown_source_file", `skipped path is not in the inventory`, sk.path);
      continue;
    }
    if (accounted.has(file.path)) {
      push("double_accounted_file", `file is both planned and skipped`, sk.path);
    }
    accounted.add(file.path);
  }

  // Every inventory file must be either planned or skipped. A file Claude never
  // mentioned is a file nobody decided about, and the brief is explicit that broken
  // and ambiguous files must be *reported*, not quietly ignored.
  for (const f of inv.files) {
    if (!accounted.has(f.path)) {
      push("unaccounted_file", "file appears in the inventory but in neither episodes nor skipped", f.relPath);
    }
  }

  // Files the inventory already knows are broken must never be planned, and must be
  // reported with a reason that matches what we measured.
  const skippedByPath = new Map(plan.skipped.map((s) => [toPosix(resolve(s.path)?.path ?? s.path), s]));
  for (const f of inv.files) {
    const broken = !f.probe.ok || f.crc.match === false;
    if (!broken) continue;
    const sk = skippedByPath.get(toPosix(f.path));
    if (!sk) {
      push("broken_file_not_reported", "file failed probing or its CRC check and must be reported in skipped", f.relPath);
      continue;
    }
    const expected: SkipReason = !f.probe.ok ? "probe_failed" : "crc_mismatch";
    if (sk.reason !== expected) {
      push("broken_file_not_reported", `skipped with reason ${sk.reason}, expected ${expected}`, f.relPath);
    }
  }

  // Unselected duplicates must be reported with their sizes, and never deleted — the
  // plan has no delete verb, so "reported" is all that is left to check.
  for (const sk of plan.skipped) {
    if (sk.reason !== "duplicate_unselected") continue;
    if (sk.sizeBytes === undefined) {
      push("duplicate_not_reported", "duplicate_unselected must report sizeBytes", sk.path);
    }
    if (!sk.duplicateOf) {
      push("duplicate_not_reported", "duplicate_unselected must name the selected copy in duplicateOf", sk.path);
    } else if (!resolve(sk.duplicateOf)) {
      push("unknown_source_file", `duplicateOf is not in the inventory`, sk.duplicateOf);
    }
  }

  // --- artwork ------------------------------------------------------------
  const framesBySeason = new Map<number, Set<string>>();
  for (const t of targets) {
    const file = resolve(t.sourcePath);
    if (!file) continue;
    const set = framesBySeason.get(t.season) ?? new Set<string>();
    for (const fr of file.frames) set.add(toPosix(fr));
    framesBySeason.set(t.season, set);
  }
  for (const season of bySeason.keys()) {
    const art = plan.seasons.find((s) => s.season === season);
    if (!art) {
      push("missing_season_artwork", `season ${season} has planned episodes but no seasons[] entry`);
      continue;
    }
    const candidates = framesBySeason.get(season) ?? new Set<string>();
    for (const [field, value] of [["posterFrame", art.posterFrame], ["thumbFrame", art.thumbFrame]] as const) {
      if (value === "") {
        if (candidates.size > 0) {
          push("missing_season_artwork", `season ${season}.${field} is empty but ${candidates.size} candidate frames exist`);
        }
        continue;
      }
      if (!candidates.has(toPosix(value))) {
        push("unknown_frame", `season ${season}.${field} ${JSON.stringify(value)} is not one of the candidate frames offered for that season`);
      }
    }
    if (plan.mode === "local" && /one pace/i.test(plan.show)) {
      const expected = ONE_PACE_DESCRIPTION(art.seasonTitle);
      if (art.seasonDescription !== expected) {
        push("season_description", `season ${season} description must be exactly ${JSON.stringify(expected)}`);
      }
    }
    if (art.seasonDescription.trim().length === 0) {
      push("season_description", `season ${season} description must not be empty`);
    }
  }
  for (const art of plan.seasons) {
    if (!bySeason.has(art.season)) {
      push("missing_season_artwork", `seasons[] has an entry for season ${art.season}, which has no planned episodes`);
    }
  }

  // --- collisions ---------------------------------------------------------
  const existing = new Set(inv.existingRelPaths.map(toPosix));
  const claimed = new Map<string, string>();
  const claim = (rel: string, by: string) => {
    const key = toPosix(rel);
    if (existing.has(key)) {
      push("collision", `target already exists in the library: ${key}`, by);
      return;
    }
    const prior = claimed.get(key);
    if (prior !== undefined) {
      push("collision", `two plan entries target the same path ${key} (also claimed by ${prior})`, by);
      return;
    }
    claimed.set(key, by);
  };
  for (const t of targets) {
    if (!isInsideRoot(`${toPosix(inv.libraryRoot)}/${t.relPath}`, inv.libraryRoot)) {
      push("path_escape", `target escapes the library root: ${t.relPath}`, t.sourcePath);
    }
    claim(t.relPath, t.sourcePath);
    claim(t.nfoRelPath, t.sourcePath);
  }
  for (const season of bySeason.keys()) {
    const dirTitle = seasonDirTitle(plan, season, seasonTitleBySeason);
    for (const rel of seasonSidecarRelPaths(plan.show, season, dirTitle)) {
      claim(rel, `season ${season}`);
    }
  }

  if (v.length > 0) return { ok: false, violations: v };
  return {
    ok: true,
    plan,
    targets,
    seasonDirs: [...bySeason.keys()]
      .sort((a, b) => a - b)
      .map((s) => seasonRelDir(plan.show, s, seasonDirTitle(plan, s, seasonTitleBySeason))),
  };
}
