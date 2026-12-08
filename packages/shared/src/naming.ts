/**
 * Filename construction and sanitisation.
 *
 * Shared by the plan validator and the executor on purpose: if they computed target
 * paths differently, the validator's collision check would be checking paths the
 * executor never writes.
 *
 * Target shape: `<Show>/<season dir>/<Show> - SxxExx - <title>.<ext>`, where the season
 * directory is either `Season NN` or `Season NN - <Arc>` depending on the show's mode.
 * See [seasonDirName].
 */

/** Characters Windows/SMB reject outright, minus the two we rewrite below. */
const ILLEGAL = /[\\/<>|*?]/g;
const CONTROL = /[\x00-\x1f\x7f]/g;
const RESERVED_DEVICE_NAMES = new Set([
  "CON", "PRN", "AUX", "NUL",
  "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
  "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
]);

export function pad2(n: number): string {
  return String(Math.trunc(Math.abs(n))).padStart(2, "0");
}

/**
 * Make a title safe for an NTFS/SMB filename component.
 *
 *   ":"  -> " -"      (keeps "Episode 3: The Fall" readable as "Episode 3 - The Fall")
 *   '"'  -> "'"
 *   \ / < > | * ? and control characters are removed
 *
 * Idempotent: `sanitizeForFilename(sanitizeForFilename(x)) === sanitizeForFilename(x)`.
 * The plan validator relies on that to reject titles that are not already sanitized.
 */
export function sanitizeForFilename(input: string): string {
  let out = input
    .replace(/:/g, " -")
    .replace(/"/g, "'")
    .replace(ILLEGAL, "")
    .replace(CONTROL, "")
    .replace(/\s+/g, " ")
    .trim()
    // Trailing dots and spaces are silently dropped by Windows, which would make the
    // name on disk differ from the name we validated.
    .replace(/[. ]+$/, "");
  const stem = out.split(".")[0] ?? "";
  if (RESERVED_DEVICE_NAMES.has(stem.toUpperCase())) out = `${out}_`;
  return out;
}

export function isSanitized(input: string): boolean {
  return input.length > 0 && sanitizeForFilename(input) === input;
}

/** Release clutter that carries no meaning once a file is in the library. */
const CLUTTER_TOKENS = [
  /\b(?:480|540|576|720|1080|1440|2160)[pi]\b/gi,
  /\b(?:4k|8k|uhd|hdr10?\+?|dolby\s?vision|sdr)\b/gi,
  /\b(?:x|h)\.?26[45]\b/gi,
  /\b(?:hevc|avc|av1|vp9|xvid|divx)\b/gi,
  /\b(?:aac|ac3|eac3|dts(?:-hd)?|truehd|flac|opus|mp3|2\.0|5\.1|7\.1)\b/gi,
  /\b(?:web-?dl|web-?rip|bd-?rip|blu-?ray|bdmv|remux|hdtv|dvdrip|dual-?audio|multi-?subs?)\b/gi,
  /\b(?:10|8)-?bits?\b/gi,
  /\brepack\b|\bproper\b|\buncensored\b|\bbatch\b/gi,
];

/**
 * Strip group tags, resolution, codecs, chapter ranges and hashes from a release name.
 * Bracketed segments go first — fan releases keep almost everything in brackets —
 * then loose tokens, then the leftover punctuation.
 */
export function stripReleaseClutter(input: string): string {
  let out = input.replace(/\.[a-z0-9]{2,4}$/i, "");

  // [Group], (1080p), [8A2F19C3], [496-498] ...
  out = out.replace(/[\[({][^\])}]*[\])}]/g, " ");
  // bare CRC32 / hash-ish tokens
  out = out.replace(/\b[0-9A-F]{8}\b/g, " ");
  // chapter / episode ranges: 496-498, 496~498
  out = out.replace(/\b\d{1,4}\s?[-~]\s?\d{1,4}\b/g, " ");
  for (const re of CLUTTER_TOKENS) out = out.replace(re, " ");
  // separators used in place of spaces
  out = out.replace(/[._]+/g, " ").replace(/\s*-\s*$/, "");
  return out.replace(/\s{2,}/g, " ").replace(/^[\s\-_]+|[\s\-_]+$/g, "").trim();
}

/**
 * The season-directory grammar, in one place.
 *
 * Both forms are accepted when *reading* a library:
 *
 *   Season 04
 *   Season 19 - Enies Lobby
 *
 * The optional ` - <title>` suffix exists because arc-split shows are unreadable
 * without it: `Season 19` through `Season 23` of One Pace tells you nothing, while
 * `Season 19 - Enies Lobby` is the only name that matches how the show is actually
 * discussed. Jellyfin and Kodi both accept it.
 *
 * `scan`, `cleanup` and the plan validator all parse with this, so a library filed
 * under either convention is fully visible to all three.
 */
export const SEASON_DIR_PATTERN = /^Season\s+(\d+)(?:\s+-\s+(.+))?$/i;

export interface ParsedSeasonDir {
  season: number;
  /** The arc/season title, or null for the bare `Season NN` form. */
  title: string | null;
}

export function parseSeasonDirName(name: string): ParsedSeasonDir | null {
  const m = SEASON_DIR_PATTERN.exec(name.trim());
  if (!m) return null;
  const title = m[2]?.trim();
  return { season: Number(m[1]), title: title && title.length > 0 ? title : null };
}

/**
 * The directory name a run *writes*.
 *
 * Passing no title, or an empty one, gives the bare `Season NN` form. The title is
 * sanitized, so a season called `Alabasta: Part 2` becomes `Season 12 - Alabasta - Part 2`
 * rather than something NTFS rejects.
 */
export function seasonDirName(season: number, seasonTitle?: string): string {
  const base = `Season ${pad2(season)}`;
  if (seasonTitle === undefined) return base;
  const suffix = sanitizeForFilename(seasonTitle);
  return suffix.length > 0 ? `${base} - ${suffix}` : base;
}

/**
 * Whether a mode's season folders carry the arc title - the whole rule, in one place.
 *
 * `local` shows are arc-split fan edits whose season titles carry the meaning, so they
 * get `Season NN - <Arc>`, which is also what my existing One Pace library uses.
 * `tmdb` shows have canonical numbered seasons and a TMDB season name that is usually
 * just "Season 4", so the suffix would be noise.
 *
 * Returns the title to pass to the path builders, or undefined for the bare form. The
 * plan validator and the executor both call this before building any season path, which
 * is what keeps the collision check checking the paths the executor actually writes.
 */
export function seasonDirTitleForMode(
  mode: "local" | "tmdb",
  seasonTitle: string | undefined,
): string | undefined {
  return mode === "local" ? seasonTitle : undefined;
}

/** Convenience: the directory name a given mode writes for a season. */
export function seasonDirNameForMode(
  mode: "local" | "tmdb",
  season: number,
  seasonTitle: string | undefined,
): string {
  return seasonDirName(season, seasonDirTitleForMode(mode, seasonTitle));
}

export function episodeTag(season: number, episode: number): string {
  return `S${pad2(season)}E${pad2(episode)}`;
}

/** `<Show> - SxxExx - <title>.<ext>`. `ext` may be given with or without the dot. */
export function episodeFileName(
  show: string,
  season: number,
  episode: number,
  title: string,
  ext: string,
): string {
  const dotExt = ext.startsWith(".") ? ext : `.${ext}`;
  const base = `${sanitizeForFilename(show)} - ${episodeTag(season, episode)} - ${sanitizeForFilename(title)}`;
  return `${base}${dotExt.toLowerCase()}`;
}

/** Library-relative target path for an episode file. Always `/`-separated. */
export function episodeRelPath(
  show: string,
  season: number,
  episode: number,
  title: string,
  ext: string,
  seasonTitle?: string,
): string {
  return [
    sanitizeForFilename(show),
    seasonDirName(season, seasonTitle),
    episodeFileName(show, season, episode, title, ext),
  ].join("/");
}

/** Library-relative path of an episode's NFO sidecar. */
export function episodeNfoRelPath(
  show: string,
  season: number,
  episode: number,
  title: string,
  ext: string,
  seasonTitle?: string,
): string {
  return episodeRelPath(show, season, episode, title, ext, seasonTitle).replace(
    /\.[^./]+$/,
    ".nfo",
  );
}

export function seasonRelDir(show: string, season: number, seasonTitle?: string): string {
  return `${sanitizeForFilename(show)}/${seasonDirName(season, seasonTitle)}`;
}

export const SEASON_ARTWORK_FILES = ["poster.jpg", "thumb.jpg", "folder.jpg"] as const;
export const SEASON_NFO_FILE = "season.nfo";

/** Everything a maintenance run writes into one season folder, besides the videos. */
export function seasonSidecarRelPaths(
  show: string,
  season: number,
  seasonTitle?: string,
): string[] {
  const dir = seasonRelDir(show, season, seasonTitle);
  return [SEASON_NFO_FILE, ...SEASON_ARTWORK_FILES].map((f) => `${dir}/${f}`);
}

/** Extension of a path, lowercased, including the dot. "" if there is none. */
export function extOf(path: string): string {
  const m = /\.[^./\\]+$/.exec(path);
  return m ? m[0].toLowerCase() : "";
}
