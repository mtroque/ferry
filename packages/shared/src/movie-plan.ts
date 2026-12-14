/**
 * Types, JSON Schema, naming helpers, and deterministic validator for movie maintenance
 * plans (`ferry-agent maintain --movie`).
 *
 * Kept separate from the episodic series plan validator (`plan.ts`) so series rules are
 * never weakened or complicated by movie-specific fields, while preserving the exact
 * same safety boundary: Claude produces a JSON plan with `--tools Read`, and this
 * validator checks every invariant before a single file is touched.
 */
import type { CrcResult, ProbeResult } from "./inventory.js";
import { extOf, isSanitized, pad2, sanitizeForFilename } from "./naming.js";
import type { PlanViolation } from "./plan-types.js";

export const SUBTITLE_EXTENSIONS = [".srt", ".ass", ".ssa", ".sub", ".vtt"] as const;

export const MOVIE_SKIP_REASONS = [
  "sample",
  "unknown",
  "probe_failed",
  "crc_mismatch",
  "out_of_scope",
  "duplicate_unselected",
  "other",
] as const;
export type MovieSkipReason = (typeof MOVIE_SKIP_REASONS)[number];

export interface MovieInventoryFile {
  /** Absolute path, `/`-separated. */
  path: string;
  /** Path relative to `downloadsRoot`. */
  relPath: string;
  sizeBytes: number;
  episodeId: string;
  probe: ProbeResult;
  crc: CrcResult;
  /** Other inventory paths with the same content-derived ID. */
  duplicateOf: string[];
}

export interface MovieInventorySubtitle {
  /** Absolute path, `/`-separated. */
  path: string;
  /** Path relative to `downloadsRoot`. */
  relPath: string;
  sizeBytes: number;
  ext: string;
}

export interface MovieInventory {
  runId: string;
  /** Explicit franchise requested via `--franchise`, if any. */
  franchise?: string;
  /** Free-text per-run rules, passed through to Claude verbatim. */
  rules?: string;
  downloadsRoot: string;
  movieRoot: string;
  /** Existing library-relative paths under `movieRoot` for collision checks. */
  existingRelPaths: string[];
  /** Existing top-level franchise folders under `movieRoot`. */
  existingFranchises: string[];
  files: MovieInventoryFile[];
  subtitles: MovieInventorySubtitle[];
}

export interface PlannedMovieSubtitle {
  /** Must be one of `inventory.subtitles` paths, verbatim. */
  sourcePath: string;
  /** Optional sanitized tag (e.g. "en", "forced", "non-english"). Empty/omitted for default. */
  tag?: string;
}

export interface PlannedMovie {
  /** Must be one of `inventory.files` paths, verbatim. */
  sourcePath: string;
  episodeId: string;
  /** Human-readable movie title (may contain ":" and quotes). */
  title: string;
  /** Sanitized title for the filename (must already satisfy `isSanitized`). */
  filenameTitle: string;
  /** 4-digit release year, when known. */
  year?: number | null;
  /** Optional sanitized franchise folder name (e.g. "Marvel", "Dune"). */
  franchise?: string | null;
  /** Optional 1-based sort prefix inside a franchise (`01 - ...`). */
  order?: number | null;
  /** Matching external subtitle files from `inventory.subtitles` to move alongside the movie. */
  subtitles: PlannedMovieSubtitle[];
}

export interface SkippedMovieFile {
  path: string;
  reason: MovieSkipReason;
  detail: string;
  sizeBytes?: number;
  duplicateOf?: string;
}

export interface MoviePlan {
  runId: string;
  movies: PlannedMovie[];
  skipped: SkippedMovieFile[];
  warnings: string[];
}

export interface PlannedSubtitleTarget {
  sourcePath: string;
  relPath: string;
  tag?: string;
}

export interface PlannedMovieTarget {
  episodeId: string;
  sourcePath: string;
  title: string;
  filenameTitle: string;
  year: number | null;
  franchise: string | null;
  order: number | null;
  /** Movie-root-relative destination path for the video. */
  relPath: string;
  subtitles: PlannedSubtitleTarget[];
}

export type MoviePlanValidation =
  | { ok: true; plan: MoviePlan; targets: PlannedMovieTarget[] }
  | { ok: false; violations: PlanViolation[] };

export const MOVIE_PLAN_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["runId", "movies", "skipped", "warnings"],
  properties: {
    runId: { type: "string", minLength: 1 },
    movies: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["sourcePath", "episodeId", "title", "filenameTitle", "subtitles"],
        properties: {
          sourcePath: { type: "string", minLength: 1 },
          episodeId: { type: "string", pattern: "^[0-9a-f]{64}$" },
          title: { type: "string", minLength: 1 },
          filenameTitle: { type: "string", minLength: 1 },
          year: { type: ["integer", "null"], minimum: 1888, maximum: 2100 },
          franchise: { type: ["string", "null"] },
          order: { type: ["integer", "null"], minimum: 1, maximum: 999 },
          subtitles: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["sourcePath"],
              properties: {
                sourcePath: { type: "string", minLength: 1 },
                tag: { type: "string" },
              },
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
          reason: { type: "string", enum: [...MOVIE_SKIP_REASONS] },
          detail: { type: "string" },
          sizeBytes: { type: "integer", minimum: 0 },
          duplicateOf: { type: "string" },
        },
      },
    },
    warnings: { type: "array", items: { type: "string" } },
  },
} as const;

/** `<[NN - ]Title[ (YYYY)]>.<ext>`. */
export function movieFileName(
  filenameTitle: string,
  ext: string,
  opts: { year?: number | null; order?: number | null } = {},
): string {
  const dotExt = ext.startsWith(".") ? ext : `.${ext}`;
  const cleanTitle = sanitizeForFilename(filenameTitle);
  const prefix = opts.order != null ? `${pad2(opts.order)} - ` : "";
  const yearTag =
    opts.year != null && !cleanTitle.endsWith(`(${opts.year})`) ? ` (${opts.year})` : "";
  return `${prefix}${cleanTitle}${yearTag}${dotExt.toLowerCase()}`;
}

/** Movie-root-relative target path (`<Movie>.<ext>` or `<Franchise>/<Movie>.<ext>`). */
export function movieRelPath(
  filenameTitle: string,
  ext: string,
  opts: { year?: number | null; franchise?: string | null; order?: number | null } = {},
): string {
  const file = movieFileName(filenameTitle, ext, { year: opts.year, order: opts.order });
  const franchise = opts.franchise ? sanitizeForFilename(opts.franchise) : "";
  return franchise.length > 0 ? `${franchise}/${file}` : file;
}

/** Movie-root-relative target path for a sidecar subtitle matching `videoRelPath`. */
export function movieSubtitleRelPath(videoRelPath: string, subExt: string, tag?: string): string {
  const dotExt = subExt.startsWith(".") ? subExt.toLowerCase() : `.${subExt.toLowerCase()}`;
  const stem = videoRelPath.replace(/\.[^./]+$/, "");
  const cleanTag = tag ? sanitizeForFilename(tag) : "";
  return cleanTag.length > 0 ? `${stem}.${cleanTag}${dotExt}` : `${stem}${dotExt}`;
}

const RELEASE_CLUTTER_PATTERNS = [
  /\b(?:480|540|576|720|1080|1440|2160)[pi]\b/i,
  /\b(?:x|h)\.?26[45]\b/i,
  /\b(?:hevc|avc|av1|xvid|divx)\b/i,
  /\b(?:web-?dl|web-?rip|bd-?rip|blu-?ray|remux|hdtv|hdts|camrip|dvdrip|tsrip)\b/i,
];

function hasReleaseClutter(name: string): boolean {
  return RELEASE_CLUTTER_PATTERNS.some((re) => re.test(name));
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function checkUnknownKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  where: string,
  violations: PlanViolation[],
): void {
  const set = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!set.has(key)) {
      violations.push({ rule: "schema", detail: `${where}: unexpected property "${key}"` });
    }
  }
}

export function parseMoviePlan(raw: unknown): { plan: MoviePlan | null; violations: PlanViolation[] } {
  const violations: PlanViolation[] = [];
  if (!isObject(raw)) {
    violations.push({ rule: "schema", detail: "plan must be a JSON object" });
    return { plan: null, violations };
  }

  checkUnknownKeys(raw, ["runId", "movies", "skipped", "warnings"], "plan", violations);

  if (typeof raw.runId !== "string" || raw.runId.length === 0) {
    violations.push({ rule: "schema", detail: "plan.runId must be a non-empty string" });
  }
  if (!Array.isArray(raw.movies)) {
    violations.push({ rule: "schema", detail: "plan.movies must be an array" });
  }
  if (!Array.isArray(raw.skipped)) {
    violations.push({ rule: "schema", detail: "plan.skipped must be an array" });
  }
  if (!Array.isArray(raw.warnings) || !raw.warnings.every((w) => typeof w === "string")) {
    violations.push({ rule: "schema", detail: "plan.warnings must be an array of strings" });
  }

  if (violations.length > 0) return { plan: null, violations };

  const movies: PlannedMovie[] = [];
  for (const [i, item] of (raw.movies as unknown[]).entries()) {
    const where = `movies[${i}]`;
    if (!isObject(item)) {
      violations.push({ rule: "schema", detail: `${where} must be an object` });
      continue;
    }
    checkUnknownKeys(
      item,
      ["sourcePath", "episodeId", "title", "filenameTitle", "year", "franchise", "order", "subtitles"],
      where,
      violations,
    );
    if (typeof item.sourcePath !== "string" || item.sourcePath.length === 0) {
      violations.push({ rule: "schema", detail: `${where}.sourcePath must be a non-empty string` });
    }
    if (typeof item.episodeId !== "string" || !/^[0-9a-f]{64}$/.test(item.episodeId)) {
      violations.push({ rule: "schema", detail: `${where}.episodeId must be a 64-char lowercase hex string` });
    }
    if (typeof item.title !== "string" || item.title.trim().length === 0) {
      violations.push({ rule: "schema", detail: `${where}.title must be a non-empty string` });
    }
    if (typeof item.filenameTitle !== "string" || item.filenameTitle.trim().length === 0) {
      violations.push({ rule: "schema", detail: `${where}.filenameTitle must be a non-empty string` });
    }
    if (
      item.year !== undefined &&
      item.year !== null &&
      (typeof item.year !== "number" || !Number.isInteger(item.year) || item.year < 1888 || item.year > 2100)
    ) {
      violations.push({ rule: "schema", detail: `${where}.year must be an integer between 1888 and 2100, or null` });
    }
    if (item.franchise !== undefined && item.franchise !== null && typeof item.franchise !== "string") {
      violations.push({ rule: "schema", detail: `${where}.franchise must be a string or null` });
    }
    if (
      item.order !== undefined &&
      item.order !== null &&
      (typeof item.order !== "number" || !Number.isInteger(item.order) || item.order < 1 || item.order > 999)
    ) {
      violations.push({ rule: "schema", detail: `${where}.order must be an integer between 1 and 999, or null` });
    }
    if (!Array.isArray(item.subtitles)) {
      violations.push({ rule: "schema", detail: `${where}.subtitles must be an array` });
      continue;
    }

    const subtitles: PlannedMovieSubtitle[] = [];
    for (const [j, sub] of item.subtitles.entries()) {
      const subWhere = `${where}.subtitles[${j}]`;
      if (!isObject(sub)) {
        violations.push({ rule: "schema", detail: `${subWhere} must be an object` });
        continue;
      }
      checkUnknownKeys(sub, ["sourcePath", "tag"], subWhere, violations);
      if (typeof sub.sourcePath !== "string" || sub.sourcePath.length === 0) {
        violations.push({ rule: "schema", detail: `${subWhere}.sourcePath must be a non-empty string` });
      }
      if (sub.tag !== undefined && typeof sub.tag !== "string") {
        violations.push({ rule: "schema", detail: `${subWhere}.tag must be a string` });
      }
      subtitles.push({
        sourcePath: String(sub.sourcePath ?? ""),
        ...(typeof sub.tag === "string" && sub.tag.trim().length > 0 ? { tag: sub.tag.trim() } : {}),
      });
    }

    movies.push({
      sourcePath: String(item.sourcePath ?? ""),
      episodeId: String(item.episodeId ?? ""),
      title: String(item.title ?? ""),
      filenameTitle: String(item.filenameTitle ?? ""),
      year: typeof item.year === "number" ? item.year : null,
      franchise: typeof item.franchise === "string" && item.franchise.trim().length > 0 ? item.franchise.trim() : null,
      order: typeof item.order === "number" ? item.order : null,
      subtitles,
    });
  }

  const validReasons = new Set<string>(MOVIE_SKIP_REASONS);
  const skipped: SkippedMovieFile[] = [];
  for (const [i, item] of (raw.skipped as unknown[]).entries()) {
    const where = `skipped[${i}]`;
    if (!isObject(item)) {
      violations.push({ rule: "schema", detail: `${where} must be an object` });
      continue;
    }
    checkUnknownKeys(item, ["path", "reason", "detail", "sizeBytes", "duplicateOf"], where, violations);
    if (typeof item.path !== "string" || item.path.length === 0) {
      violations.push({ rule: "schema", detail: `${where}.path must be a non-empty string` });
    }
    if (typeof item.reason !== "string" || !validReasons.has(item.reason)) {
      violations.push({ rule: "schema", detail: `${where}.reason must be one of: ${MOVIE_SKIP_REASONS.join(", ")}` });
    }
    if (typeof item.detail !== "string") {
      violations.push({ rule: "schema", detail: `${where}.detail must be a string` });
    }
    skipped.push({
      path: String(item.path ?? ""),
      reason: item.reason as MovieSkipReason,
      detail: String(item.detail ?? ""),
      ...(typeof item.sizeBytes === "number" ? { sizeBytes: item.sizeBytes } : {}),
      ...(typeof item.duplicateOf === "string" ? { duplicateOf: item.duplicateOf } : {}),
    });
  }

  if (violations.length > 0) return { plan: null, violations };

  return {
    plan: {
      runId: raw.runId as string,
      movies,
      skipped,
      warnings: raw.warnings as string[],
    },
    violations: [],
  };
}

function lookupFile(inventory: MovieInventory, path: string): MovieInventoryFile | undefined {
  const needle = path.replace(/\\/g, "/");
  return inventory.files.find((f) => f.path === needle || f.relPath === needle);
}

function lookupSubtitle(inventory: MovieInventory, path: string): MovieInventorySubtitle | undefined {
  const needle = path.replace(/\\/g, "/");
  return inventory.subtitles.find((s) => s.path === needle || s.relPath === needle);
}

/**
 * Deterministically validate a movie maintenance plan against the measured inventory.
 * Any violation aborts the run before any file on disk is moved or deleted.
 */
export function validateMoviePlan(raw: unknown, inventory: MovieInventory): MoviePlanValidation {
  const parsed = parseMoviePlan(raw);
  if (!parsed.plan) return { ok: false, violations: parsed.violations };
  const plan = parsed.plan;
  const violations: PlanViolation[] = [];

  if (plan.runId !== inventory.runId) {
    violations.push({
      rule: "run-id",
      detail: `plan.runId "${plan.runId}" does not match inventory "${inventory.runId}"`,
    });
  }

  const seenFiles = new Set<string>();
  const seenEpisodeIds = new Set<string>();
  const seenSubtitles = new Set<string>();
  const existingRelLower = new Set(inventory.existingRelPaths.map((p) => p.toLowerCase()));
  const plannedRelLower = new Set<string>();
  const targets: PlannedMovieTarget[] = [];

  const requiredFranchise = inventory.franchise ? sanitizeForFilename(inventory.franchise) : null;

  for (const movie of plan.movies) {
    const file = lookupFile(inventory, movie.sourcePath);
    if (!file) {
      violations.push({
        rule: "source-exists",
        path: movie.sourcePath,
        detail: "movie sourcePath is not in inventory.files",
      });
      continue;
    }
    if (seenFiles.has(file.path)) {
      violations.push({
        rule: "duplicate-source",
        path: file.relPath,
        detail: "source file appears more than once in the plan",
      });
      continue;
    }
    seenFiles.add(file.path);

    if (movie.episodeId !== file.episodeId) {
      violations.push({
        rule: "episode-id",
        path: file.relPath,
        detail: `episodeId "${movie.episodeId}" does not match inventory "${file.episodeId}"`,
      });
    }
    if (!file.probe.ok) {
      violations.push({
        rule: "probe-failed",
        path: file.relPath,
        detail: "cannot file a video that failed ffprobe; put it in skipped",
      });
    }
    if (file.crc.match === false) {
      violations.push({
        rule: "crc-mismatch",
        path: file.relPath,
        detail: "cannot file a video whose CRC32 does not match its filename; put it in skipped",
      });
    }
    if (seenEpisodeIds.has(file.episodeId)) {
      violations.push({
        rule: "duplicate-content",
        path: file.relPath,
        detail: "another planned movie has the same content-derived episodeId",
      });
    }
    seenEpisodeIds.add(file.episodeId);

    if (!isSanitized(movie.filenameTitle)) {
      violations.push({
        rule: "filename-sanitized",
        path: file.relPath,
        detail: `filenameTitle "${movie.filenameTitle}" is not sanitized (expected "${sanitizeForFilename(movie.filenameTitle)}")`,
      });
    }
    if (hasReleaseClutter(movie.filenameTitle)) {
      violations.push({
        rule: "filename-clutter",
        path: file.relPath,
        detail: `filenameTitle "${movie.filenameTitle}" still contains release clutter (resolution/codec/source tags)`,
      });
    }

    const franchise = movie.franchise ?? null;
    if (requiredFranchise !== null && franchise !== requiredFranchise) {
      violations.push({
        rule: "franchise-mismatch",
        path: file.relPath,
        detail: `expected franchise "${requiredFranchise}" (from --franchise), got "${franchise ?? ""}"`,
      });
    }
    if (franchise !== null) {
      if (!isSanitized(franchise) || franchise.includes("..")) {
        violations.push({
          rule: "franchise-sanitized",
          path: file.relPath,
          detail: `franchise "${franchise}" must be a single sanitized folder name`,
        });
      }
    }

    const ext = extOf(file.path);
    if (!ext) {
      violations.push({
        rule: "extension",
        path: file.relPath,
        detail: "source video has no file extension",
      });
      continue;
    }

    const relPath = movieRelPath(movie.filenameTitle, ext, {
      year: movie.year ?? null,
      franchise,
      order: movie.order ?? null,
    });
    if (relPath.startsWith("..") || relPath.includes("/../")) {
      violations.push({
        rule: "path-escape",
        path: file.relPath,
        detail: `target path "${relPath}" escapes movieRoot`,
      });
    }

    const relKey = relPath.toLowerCase();
    if (existingRelLower.has(relKey)) {
      violations.push({
        rule: "collision-existing",
        path: file.relPath,
        detail: `destination "${relPath}" already exists in the movie library`,
      });
    }
    if (plannedRelLower.has(relKey)) {
      violations.push({
        rule: "collision-planned",
        path: file.relPath,
        detail: `two movies in this plan write to "${relPath}"`,
      });
    }
    plannedRelLower.add(relKey);

    const subTargets: PlannedSubtitleTarget[] = [];
    for (const sub of movie.subtitles) {
      const invSub = lookupSubtitle(inventory, sub.sourcePath);
      if (!invSub) {
        violations.push({
          rule: "subtitle-exists",
          path: sub.sourcePath,
          detail: "subtitle sourcePath is not in inventory.subtitles",
        });
        continue;
      }
      if (seenSubtitles.has(invSub.path)) {
        violations.push({
          rule: "duplicate-subtitle",
          path: invSub.relPath,
          detail: "subtitle file is claimed more than once in the plan",
        });
        continue;
      }
      seenSubtitles.add(invSub.path);

      if (sub.tag && !isSanitized(sub.tag)) {
        violations.push({
          rule: "subtitle-tag-sanitized",
          path: invSub.relPath,
          detail: `subtitle tag "${sub.tag}" is not sanitized (expected "${sanitizeForFilename(sub.tag)}")`,
        });
      }

      const subRelPath = movieSubtitleRelPath(relPath, invSub.ext, sub.tag);
      const subRelKey = subRelPath.toLowerCase();
      if (existingRelLower.has(subRelKey)) {
        violations.push({
          rule: "collision-existing",
          path: invSub.relPath,
          detail: `subtitle destination "${subRelPath}" already exists in the movie library`,
        });
      }
      if (plannedRelLower.has(subRelKey)) {
        violations.push({
          rule: "collision-planned",
          path: invSub.relPath,
          detail: `two subtitles in this plan write to "${subRelPath}" (add a distinct tag)`,
        });
      }
      plannedRelLower.add(subRelKey);
      subTargets.push({
        sourcePath: invSub.path,
        relPath: subRelPath,
        ...(sub.tag ? { tag: sub.tag } : {}),
      });
    }

    targets.push({
      episodeId: file.episodeId,
      sourcePath: file.path,
      title: movie.title.trim(),
      filenameTitle: movie.filenameTitle,
      year: movie.year ?? null,
      franchise,
      order: movie.order ?? null,
      relPath,
      subtitles: subTargets,
    });
  }

  for (const skip of plan.skipped) {
    const file = lookupFile(inventory, skip.path);
    if (!file) {
      violations.push({
        rule: "source-exists",
        path: skip.path,
        detail: "skipped path is not in inventory.files",
      });
      continue;
    }
    if (seenFiles.has(file.path)) {
      violations.push({
        rule: "duplicate-source",
        path: file.relPath,
        detail: "source file appears in both movies and skipped (or twice in skipped)",
      });
      continue;
    }
    seenFiles.add(file.path);
  }

  for (const file of inventory.files) {
    if (!seenFiles.has(file.path)) {
      violations.push({
        rule: "unaccounted-file",
        path: file.relPath,
        detail: "video in inventory.files was neither filed nor listed in skipped",
      });
    }
  }

  if (violations.length > 0) return { ok: false, violations };
  return { ok: true, plan, targets };
}
