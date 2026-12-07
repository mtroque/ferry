/**
 * Filename construction and sanitisation.
 *
 * Shared by the plan validator and the executor on purpose: if they computed target
 * paths differently, the validator's collision check would be checking paths the
 * executor never writes.
 *
 * Target shape: `<Show>/Season NN/<Show> - SxxExx - <title>.<ext>`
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

export function seasonDirName(season: number): string {
  return `Season ${pad2(season)}`;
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
): string {
  return [
    sanitizeForFilename(show),
    seasonDirName(season),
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
): string {
  return episodeRelPath(show, season, episode, title, ext).replace(/\.[^./]+$/, ".nfo");
}

export function seasonRelDir(show: string, season: number): string {
  return `${sanitizeForFilename(show)}/${seasonDirName(season)}`;
}

export const SEASON_ARTWORK_FILES = ["poster.jpg", "thumb.jpg", "folder.jpg"] as const;
export const SEASON_NFO_FILE = "season.nfo";

/** Everything a maintenance run writes into one season folder, besides the videos. */
export function seasonSidecarRelPaths(show: string, season: number): string[] {
  const dir = seasonRelDir(show, season);
  return [SEASON_NFO_FILE, ...SEASON_ARTWORK_FILES].map((f) => `${dir}/${f}`);
}

/** Extension of a path, lowercased, including the dot. "" if there is none. */
export function extOf(path: string): string {
  const m = /\.[^./\\]+$/.exec(path);
  return m ? m[0].toLowerCase() : "";
}
