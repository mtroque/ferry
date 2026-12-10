/**
 * One Pace episode catalog fetcher (`https://onepace.net/en/watch`).
 *
 * Older 720p One Pace batch releases carry no embedded title metadata and only name
 * files `<Arc Name> NN`. The One Pace watch page embeds the full arc/episode catalog
 * in its Next.js RSC payload (`self.__next_f.push`), so the agent can fetch official
 * episode titles once during inventory without Claude ever touching the network.
 */
import type { FetchLike } from "../server-client.js";

export const ONE_PACE_WATCH_URL = "https://onepace.net/en/watch";

export interface OnePaceEpisode {
  /** Episode / part number within the arc (usually 1, 2, 3...; occasionally 0 or 1.5). */
  part: number;
  title: string;
}

export interface OnePaceArc {
  slug: string;
  title: string;
  special: boolean;
  episodes: OnePaceEpisode[];
}

export interface OnePaceCatalog {
  sourceUrl: string;
  arcs: OnePaceArc[];
}

/** True when a show name refers to One Pace. */
export function isOnePaceShow(showName: string): boolean {
  return /one\s*pace/i.test(showName);
}

/**
 * Decode all `self.__next_f.push([1,"..."])` string payloads from Next.js App Router
 * HTML and concatenate them into the raw RSC stream.
 */
function extractRscStream(html: string): string {
  const re = /self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g;
  const parts: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    try {
      const decoded = JSON.parse(`"${match[1]}"`);
      if (typeof decoded === "string") parts.push(decoded);
    } catch {
      // Ignore malformed chunks; the segments payload lives in a valid JSON string chunk.
    }
  }
  return parts.join("");
}

/**
 * Slice a balanced JSON array starting at `startIndex` (which must point at `[`).
 * Returns null if the array is unterminated.
 */
function sliceJsonArray(text: string, startIndex: number): string | null {
  if (text[startIndex] !== "[") return null;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = startIndex; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return text.slice(startIndex, i + 1);
    }
  }
  return null;
}

/**
 * Parse One Pace arcs and episode titles from the `https://onepace.net/en/watch` HTML.
 * Throws if the expected `segments` array cannot be found or parsed.
 */
export function parseOnePaceWatchHtml(html: string, sourceUrl = ONE_PACE_WATCH_URL): OnePaceCatalog {
  const stream = extractRscStream(html);
  const marker = '"segments":[';
  const markerIdx = stream.indexOf(marker);
  if (markerIdx < 0) {
    throw new Error("could not find One Pace segments data in watch page");
  }

  const arrayStart = markerIdx + marker.length - 1;
  const rawArray = sliceJsonArray(stream, arrayStart);
  if (!rawArray) {
    throw new Error("unterminated One Pace segments array in watch page");
  }

  const rawSegments = JSON.parse(rawArray);
  if (!Array.isArray(rawSegments)) {
    throw new Error("One Pace segments payload is not an array");
  }

  const arcs: OnePaceArc[] = [];
  for (const seg of rawSegments) {
    if (!seg || typeof seg !== "object") continue;
    const slug = typeof seg.slug === "string" ? seg.slug.trim() : "";
    const title = typeof seg.title === "string" ? seg.title.trim() : "";
    if (!slug || !title) continue;

    const rawParts = Array.isArray(seg.parts) ? seg.parts : [];
    const episodes: OnePaceEpisode[] = [];
    for (const part of rawParts) {
      if (!part || typeof part !== "object") continue;
      if (typeof part.part !== "number" || !Number.isFinite(part.part)) continue;
      const epTitle = typeof part.title === "string" ? part.title.trim() : "";
      if (!epTitle) continue;
      episodes.push({ part: part.part, title: epTitle });
    }

    arcs.push({
      slug,
      title,
      special: seg.special === true,
      episodes,
    });
  }

  if (arcs.length === 0) {
    throw new Error("One Pace watch page yielded zero arcs");
  }

  return { sourceUrl, arcs };
}

/** Fetch and parse the One Pace catalog from `onepace.net/en/watch`. */
export async function fetchOnePaceCatalog(
  options: { url?: string; fetchImpl?: FetchLike; timeoutMs?: number } = {},
): Promise<OnePaceCatalog> {
  const url = options.url ?? ONE_PACE_WATCH_URL;
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 20_000);

  try {
    const res = await fetchImpl(url, {
      headers: { "user-agent": "ferry-agent/1.2 (+https://onepace.net/en/watch)" },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`One Pace watch page returned HTTP ${res.status}`);
    }
    const html = await res.text();
    return parseOnePaceWatchHtml(html, url);
  } finally {
    clearTimeout(timer);
  }
}

/** Normalise an arc title for forgiving lookup (case, punctuation, whitespace). */
function normalizeArcKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Look up an arc in a fetched catalog by title or slug. */
export function findOnePaceArc(catalog: OnePaceCatalog, arcName: string): OnePaceArc | undefined {
  const exact = catalog.arcs.find((a) => a.title.toLowerCase() === arcName.trim().toLowerCase());
  if (exact) return exact;
  const key = normalizeArcKey(arcName);
  return catalog.arcs.find((a) => normalizeArcKey(a.title) === key || normalizeArcKey(a.slug) === key);
}

/** Look up a specific episode title within an arc by part number. */
export function findOnePaceEpisodeTitle(
  catalog: OnePaceCatalog,
  arcName: string,
  partNumber: number,
): string | null {
  const arc = findOnePaceArc(catalog, arcName);
  if (!arc) return null;
  return arc.episodes.find((e) => e.part === partNumber)?.title ?? null;
}
