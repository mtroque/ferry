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

export interface OnePaceDownloadScope {
  complete: boolean;
  count: number;
  range: string;
}

export interface OnePaceDownload {
  /** 40-char BitTorrent infohash (lowercase). Empty when this entry only points at a batch. */
  id: string;
  resolution: number | null;
  /** Standard cut is null; alternates include "extended" or "alternate_g8". */
  cut: string | null;
  magnetHref: string | null;
  /** Relative path on onepace.net (e.g. `/torrents/<hash>.torrent`). */
  torrentHref: string | null;
  nyaaHref: string | null;
  /** Present on episode entries that are only distributed via the arc's batch torrent. */
  batchHref: string | null;
  sizeLabel: string | null;
  partTitle: string | null;
  scope: OnePaceDownloadScope | null;
  supersededCount: number;
  supersededRange: string;
}

export interface OnePaceEpisode {
  /** Episode / part number within the arc (usually 1, 2, 3...; occasionally 0 or 1.5). */
  part: number;
  title: string;
  downloads?: OnePaceDownload[];
}

export interface OnePaceArc {
  slug: string;
  title: string;
  special: boolean;
  unfinished?: boolean;
  downloads?: OnePaceDownload[];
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

/** Next.js RSC encodes `undefined` values as the literal string `"$undefined"`. */
function rscString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed !== "$undefined" ? trimmed : null;
}

function parseDownloads(raw: unknown): OnePaceDownload[] {
  if (!Array.isArray(raw)) return [];
  const out: OnePaceDownload[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const d = item as Record<string, unknown>;
    const id = (rscString(d.id) ?? "").toLowerCase();
    const magnetHref = rscString(d.magnetHref);
    const torrentHref = rscString(d.torrentHref);
    const batchHref = rscString(d.batchHref);
    if (!magnetHref && !torrentHref && !batchHref) continue;

    let scope: OnePaceDownloadScope | null = null;
    if (d.scope && typeof d.scope === "object") {
      const s = d.scope as Record<string, unknown>;
      if (typeof s.complete === "boolean" && typeof s.count === "number") {
        scope = {
          complete: s.complete,
          count: s.count,
          range: rscString(s.range) ?? "",
        };
      }
    }

    out.push({
      id,
      resolution: typeof d.resolution === "number" && Number.isFinite(d.resolution) ? d.resolution : null,
      cut: rscString(d.cut),
      magnetHref,
      torrentHref,
      nyaaHref: rscString(d.nyaaHref),
      batchHref,
      sizeLabel: rscString(d.sizeLabel),
      partTitle: rscString(d.partTitle),
      scope,
      supersededCount:
        typeof d.supersededCount === "number" && Number.isFinite(d.supersededCount) ? d.supersededCount : 0,
      supersededRange: rscString(d.supersededRange) ?? "",
    });
  }
  return out;
}

/**
 * Parse One Pace arcs, episode titles, and torrent download metadata from the
 * `https://onepace.net/en/watch` HTML. Throws if the expected `segments` array
 * cannot be found or parsed.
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
      const epDownloads = parseDownloads(part.downloads);
      episodes.push({
        part: part.part,
        title: epTitle,
        ...(epDownloads.length > 0 ? { downloads: epDownloads } : {}),
      });
    }

    const arcDownloads = parseDownloads(seg.downloads);
    arcs.push({
      slug,
      title,
      special: seg.special === true,
      ...(seg.unfinished === true ? { unfinished: true } : {}),
      ...(arcDownloads.length > 0 ? { downloads: arcDownloads } : {}),
      episodes,
    });
  }

  if (arcs.length === 0) {
    throw new Error("One Pace watch page yielded zero arcs");
  }

  return { sourceUrl, arcs };
}

/**
 * Strip download links before embedding the catalog in `inventory.json` so Claude's
 * maintenance prompt only carries arc/episode titles.
 */
export function stripOnePaceDownloads(catalog: OnePaceCatalog): OnePaceCatalog {
  return {
    sourceUrl: catalog.sourceUrl,
    arcs: catalog.arcs.map((arc) => ({
      slug: arc.slug,
      title: arc.title,
      special: arc.special,
      episodes: arc.episodes.map((ep) => ({ part: ep.part, title: ep.title })),
    })),
  };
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

export interface SelectedArcTorrent {
  /** 40-char lowercase infohash (used to deduplicate against qBittorrent). */
  hash: string;
  magnetHref: string;
  torrentUrl: string | null;
  label: string;
  kind: "batch" | "episode";
  resolution: number | null;
  sizeLabel: string | null;
  supersededRange: string;
}

function preferStandardCut(downloads: OnePaceDownload[]): OnePaceDownload[] {
  const standard = downloads.filter((d) => d.cut === null);
  return standard.length > 0 ? standard : downloads;
}

/**
 * Pick the torrents needed to download a One Pace arc.
 *
 * One Pace mixes three layouts across arcs:
 *   1. Complete arc batch (e.g. Marineford, Thriller Bark) -> 1 arc-level torrent.
 *   2. Individual episode torrents (e.g. Post-War, Egghead) -> N part-level torrents.
 *   3. Partial or partially-superseded batch + individual episode redos/continuations
 *      (e.g. Fishman Island, Wano) -> the batch plus the individual part torrents.
 *
 * Alternate cuts (`extended`, `alternate_g8`) are skipped when a standard cut exists,
 * and entries are deduplicated by infohash because single-episode arcs list the same
 * torrent on both the arc and its sole part.
 */
export function selectArcTorrents(
  arc: OnePaceArc,
  origin = "https://onepace.net",
): SelectedArcTorrent[] {
  const seen = new Set<string>();
  const out: SelectedArcTorrent[] = [];
  const base = origin.replace(/\/+$/, "");

  const push = (d: OnePaceDownload, kind: "batch" | "episode", label: string) => {
    if (!d.magnetHref) return;
    const hash = d.id || extractInfohashFromMagnet(d.magnetHref);
    if (!hash || seen.has(hash)) return;
    seen.add(hash);
    out.push({
      hash,
      magnetHref: d.magnetHref,
      torrentUrl: d.torrentHref ? `${base}${d.torrentHref.startsWith("/") ? "" : "/"}${d.torrentHref}` : null,
      label,
      kind,
      resolution: d.resolution,
      sizeLabel: d.sizeLabel,
      supersededRange: d.supersededRange,
    });
  };

  for (const d of preferStandardCut(arc.downloads ?? [])) {
    const suffix = d.partTitle
      ? ` ${d.partTitle}`
      : d.scope && !d.scope.complete && d.scope.range
        ? ` (${d.scope.range})`
        : " (batch)";
    push(d, "batch", `${arc.title}${suffix}`);
  }

  for (const ep of arc.episodes) {
    for (const d of preferStandardCut(ep.downloads ?? [])) {
      // Skip batchHref-only pointers; the arc-level batch above already covers them.
      if (!d.magnetHref) continue;
      const partStr = Number.isInteger(ep.part) ? String(ep.part).padStart(2, "0") : String(ep.part);
      push(d, "episode", `${arc.title} ${partStr} - ${ep.title}`);
    }
  }

  return out;
}

/** Extract a 40-char hex btih infohash from a magnet URI if `id` was missing. */
export function extractInfohashFromMagnet(magnetHref: string): string {
  const m = /xt=urn:btih:([a-f0-9]{40})/i.exec(magnetHref);
  return m ? m[1]!.toLowerCase() : "";
}
