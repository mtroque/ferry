/**
 * Best-effort official movie poster lookup for `ferry-agent maintain --movie`.
 *
 * Uses TMDB when `tmdbApiKey` is configured, and falls back to IMDb's public
 * suggestion endpoint (no API key required) when it is not. Always non-fatal:
 * callers log a warning and continue filing the movie if no poster is found or
 * the machine is offline.
 */

export interface FetchedPoster {
  bytes: Uint8Array;
  source: "tmdb" | "imdb";
  url: string;
}

export interface FetchMoviePosterOptions {
  title: string;
  year?: number | null;
  tmdbApiKey?: string;
  /** Injectable fetch implementation for offline tests. */
  fetchImpl?: typeof fetch;
  /** Per-request timeout in ms (default 15_000). */
  timeoutMs?: number;
}

const TMDB_API = "https://api.themoviedb.org/3";
const TMDB_IMAGE = "https://image.tmdb.org/t/p/w780";
const IMDB_SUGGEST = "https://v3.sg.media-imdb.com/suggestion/x";

function normalizeTitle(s: string): string {
  return s
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function titleMatches(candidate: string, query: string): "exact" | "close" | "none" {
  const a = normalizeTitle(candidate);
  const b = normalizeTitle(query);
  if (!a || !b) return "none";
  if (a === b) return "exact";
  if (a.includes(b) || b.includes(a)) return "close";
  return "none";
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number,
  headers: Record<string, string> = {},
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, {
      headers: { "user-agent": "ferry-agent/1.2", ...headers },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function downloadImage(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number,
): Promise<Uint8Array | null> {
  const res = await fetchWithTimeout(fetchImpl, url, timeoutMs);
  if (!res.ok) return null;
  const bytes = new Uint8Array(await res.arrayBuffer());
  // Reject tiny/corrupt payloads or HTML error pages.
  if (bytes.byteLength < 1024) return null;
  const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
  const isPng = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  if (!isJpeg && !isPng) return null;
  return bytes;
}

async function lookupTmdbPoster(
  title: string,
  year: number | null | undefined,
  apiKey: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<FetchedPoster | null> {
  const url = new URL(`${TMDB_API}/search/movie`);
  url.searchParams.set("api_key", apiKey);
  url.searchParams.set("query", title);
  if (year != null) url.searchParams.set("year", String(year));

  const res = await fetchWithTimeout(fetchImpl, url.toString(), timeoutMs, {
    accept: "application/json",
  });
  if (!res.ok) return null;
  const body = (await res.json()) as {
    results?: { title?: string; release_date?: string; poster_path?: string | null }[];
  };
  const results = (body.results ?? []).filter((r) => typeof r.poster_path === "string" && r.poster_path.length > 0);
  if (results.length === 0) return null;

  const pick =
    results.find((r) => titleMatches(r.title ?? "", title) === "exact") ??
    results[0]!;
  const posterUrl = `${TMDB_IMAGE}${pick.poster_path}`;
  const bytes = await downloadImage(fetchImpl, posterUrl, timeoutMs);
  if (!bytes) return null;
  return { bytes, source: "tmdb", url: posterUrl };
}

interface ImdbSuggestItem {
  id?: string;
  l?: string;
  qid?: string;
  y?: number;
  i?: { imageUrl?: string; width?: number; height?: number };
}

/** Rewrite full-size IMDb image URLs (`._V1_.jpg`) to ~800px wide so downloads stay light. */
export function resizeImdbPosterUrl(url: string): string {
  return url.replace(/\._V1_\.(jpg|jpeg)$/i, "._V1_UX800_.$1");
}

function scoreImdbCandidate(item: ImdbSuggestItem, title: string, year: number | null | undefined): number {
  if (!item.i?.imageUrl || !item.l) return -1;
  const isMovie = item.qid === "movie" || item.qid === "tvMovie";
  if (!isMovie) return -1;

  const match = titleMatches(item.l, title);
  if (match === "none") return -1;

  let score = match === "exact" ? 100 : 50;
  if (year != null && typeof item.y === "number") {
    const diff = Math.abs(item.y - year);
    if (diff === 0) score += 40;
    else if (diff === 1) score += 15;
    else score -= 30;
  }
  if (item.qid === "movie") score += 10;
  return score;
}

async function lookupImdbPoster(
  title: string,
  year: number | null | undefined,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<FetchedPoster | null> {
  const queries = year != null ? [`${title} ${year}`, title] : [title];
  for (const query of queries) {
    const url = `${IMDB_SUGGEST}/${encodeURIComponent(query.toLowerCase())}.json`;
    const res = await fetchWithTimeout(fetchImpl, url, timeoutMs, {
      accept: "application/json",
    });
    if (!res.ok) continue;
    const body = (await res.json()) as { d?: ImdbSuggestItem[] };
    const ranked = (body.d ?? [])
      .map((item) => ({ item, score: scoreImdbCandidate(item, title, year) }))
      .filter((x) => x.score >= 50)
      .sort((a, b) => b.score - a.score);
    const best = ranked[0]?.item;
    if (!best?.i?.imageUrl) continue;

    const posterUrl = resizeImdbPosterUrl(best.i.imageUrl);
    const bytes = await downloadImage(fetchImpl, posterUrl, timeoutMs);
    if (bytes) return { bytes, source: "imdb", url: posterUrl };
  }
  return null;
}

/**
 * Fetch an official movie poster (TMDB if configured, otherwise IMDb suggestion API).
 * Returns `null` when no confident match or poster image is available.
 */
export async function fetchOfficialMoviePoster(
  options: FetchMoviePosterOptions,
): Promise<FetchedPoster | null> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;

  if (options.tmdbApiKey && options.tmdbApiKey.trim().length > 0) {
    try {
      const tmdb = await lookupTmdbPoster(
        options.title,
        options.year,
        options.tmdbApiKey.trim(),
        fetchImpl,
        timeoutMs,
      );
      if (tmdb) return tmdb;
    } catch {
      // Fall through to IMDb lookup.
    }
  }

  try {
    return await lookupImdbPoster(options.title, options.year, fetchImpl, timeoutMs);
  } catch {
    return null;
  }
}
