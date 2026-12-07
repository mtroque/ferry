/**
 * TMDB context for `tmdb` mode.
 *
 * The agent fetches; Claude only matches. Titles, overviews, air dates and artwork URLs
 * all come from here, so nothing in a `tmdb`-mode NFO is ever recalled or invented.
 */
export interface TmdbSearchResult {
  id: number;
  name: string;
  originalName: string;
  firstAirDate: string | null;
  overview: string;
}

export interface TmdbEpisode {
  episodeNumber: number;
  seasonNumber: number;
  id: number;
  name: string;
  overview: string;
  airDate: string | null;
  stillPath: string | null;
}

export interface TmdbSeason {
  seasonNumber: number;
  name: string;
  overview: string;
  posterPath: string | null;
  episodes: TmdbEpisode[];
}

export interface TmdbContext {
  query: string;
  results: TmdbSearchResult[];
  show?: {
    id: number;
    name: string;
    numberOfSeasons: number;
    seasons: { seasonNumber: number; episodeCount: number; name: string }[];
  };
  seasons?: TmdbSeason[];
  /** Prefix for poster/still paths, e.g. https://image.tmdb.org/t/p/original */
  imageBase: string;
}

import type { FetchLike } from "../server-client.ts";

const API = "https://api.themoviedb.org/3";
export const TMDB_IMAGE_BASE = "https://image.tmdb.org/t/p/original";

export class TmdbClient {
  constructor(
    private readonly apiKey: string,
    private readonly fetchImpl: FetchLike = fetch,
  ) {
    if (apiKey.length === 0) throw new Error("tmdb mode needs a tmdbApiKey in the agent config");
  }

  private async get<T>(path: string, params: Record<string, string> = {}): Promise<T> {
    const url = new URL(`${API}${path}`);
    url.searchParams.set("api_key", this.apiKey);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    const res = await this.fetchImpl(url.toString());
    if (!res.ok) {
      // The key is in the query string, so the URL must never reach a log.
      throw new Error(`TMDB ${res.status} for ${path}`);
    }
    return (await res.json()) as T;
  }

  async search(query: string): Promise<TmdbSearchResult[]> {
    const data = await this.get<{ results?: any[] }>("/search/tv", { query });
    return (data.results ?? []).slice(0, 10).map((r) => ({
      id: r.id,
      name: r.name,
      originalName: r.original_name,
      firstAirDate: r.first_air_date ?? null,
      overview: r.overview ?? "",
    }));
  }

  async show(id: number): Promise<NonNullable<TmdbContext["show"]>> {
    const data = await this.get<any>(`/tv/${id}`);
    return {
      id: data.id as number,
      name: data.name as string,
      numberOfSeasons: (data.number_of_seasons ?? 0) as number,
      seasons: (data.seasons ?? []).map((s: any) => ({
        seasonNumber: s.season_number as number,
        episodeCount: (s.episode_count ?? 0) as number,
        name: (s.name ?? "") as string,
      })),
    };
  }

  async season(showId: number, seasonNumber: number): Promise<TmdbSeason> {
    const data = await this.get<any>(`/tv/${showId}/season/${seasonNumber}`);
    return {
      seasonNumber,
      name: data.name ?? `Season ${seasonNumber}`,
      overview: data.overview ?? "",
      posterPath: data.poster_path ?? null,
      episodes: (data.episodes ?? []).map((e: any) => ({
        episodeNumber: e.episode_number,
        seasonNumber: e.season_number,
        id: e.id,
        name: e.name ?? "",
        overview: e.overview ?? "",
        airDate: e.air_date ?? null,
        stillPath: e.still_path ?? null,
      })),
    };
  }

  /** Download an image (poster or still) to `destination`. */
  async downloadImage(path: string, destination: string): Promise<void> {
    const res = await this.fetchImpl(`${TMDB_IMAGE_BASE}${path}`);
    if (!res.ok) throw new Error(`TMDB image ${res.status} for ${path}`);
    await Bun.write(destination, await res.arrayBuffer());
  }
}

/**
 * Build the context block embedded in the inventory: the search results, the show, and
 * every season that already exists plus the next one — enough for Claude to resolve
 * absolute numbering and specials without being able to go looking for more.
 */
export async function buildTmdbContext(
  client: TmdbClient,
  query: string,
  tmdbId: number | undefined,
): Promise<TmdbContext> {
  const results = await client.search(query);
  const id = tmdbId ?? results[0]?.id;
  const context: TmdbContext = { query, results, imageBase: TMDB_IMAGE_BASE };
  if (id === undefined) return context;

  const show = await client.show(id);
  context.show = show;
  const wanted = show.seasons
    .map((s) => s.seasonNumber)
    .filter((n) => Number.isInteger(n))
    .sort((a, b) => a - b);
  context.seasons = [];
  for (const seasonNumber of wanted) {
    try {
      context.seasons.push(await client.season(id, seasonNumber));
    } catch {
      // A season TMDB will not serve is simply absent from the context.
    }
  }
  return context;
}
