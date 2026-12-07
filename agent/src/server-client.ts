/**
 * Thin client for ferry-server. Every call is explicit about failure, because the
 * agent's destructive command (`cleanup`) must delete nothing when the server is
 * unreachable — a thrown error here is the safety mechanism.
 */
import type {
  CatalogEpisodeInput,
  CatalogRegisterResponse,
  CatalogRemovedResponse,
  CatalogResponse,
  EpisodeState,
  HealthResponse,
  StateResponse,
} from "@ferry/shared";

export class ServerError extends Error {
  constructor(readonly status: number, readonly body: string, url: string) {
    super(`ferry-server ${status} for ${url}: ${body.slice(0, 200)}`);
    this.name = "ServerError";
  }
}

/**
 * Just enough of `fetch` to be swappable. Tests inject a Hono app's `fetch` directly,
 * which is how the agent's client gets exercised against the real server.
 */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response> | Response;

export class FerryServerClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  private async call<T>(path: string, init?: { method: string; body: unknown }): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const res = await this.fetchImpl(url, {
      method: init?.method ?? "GET",
      headers: {
        authorization: `Bearer ${this.token}`,
        ...(init ? { "content-type": "application/json" } : {}),
      },
      body: init ? JSON.stringify(init.body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) throw new ServerError(res.status, text, url);
    return (text.length > 0 ? JSON.parse(text) : null) as T;
  }

  health(): Promise<HealthResponse> {
    return this.call<HealthResponse>("/health");
  }

  /** True when the server answered; never throws, for use in status output. */
  async reachable(): Promise<boolean> {
    try {
      await this.health();
      return true;
    } catch {
      return false;
    }
  }

  registerEpisodes(episodes: CatalogEpisodeInput[]): Promise<CatalogRegisterResponse> {
    if (episodes.length === 0) return Promise.resolve({ upserted: 0, unchanged: 0 });
    return this.call<CatalogRegisterResponse>("/catalog/episodes", {
      method: "POST",
      body: { episodes },
    });
  }

  markRemoved(episodeIds: string[]): Promise<CatalogRemovedResponse> {
    if (episodeIds.length === 0) return Promise.resolve({ removed: 0, unknown: [] });
    return this.call<CatalogRemovedResponse>("/catalog/removed", {
      method: "POST",
      body: { episodeIds },
    });
  }

  async catalog(): Promise<CatalogResponse> {
    return this.call<CatalogResponse>("/catalog");
  }

  /** Fresh watched/progress state. `cleanup` must call this at run time, never a cache. */
  async states(): Promise<Map<string, EpisodeState>> {
    const res = await this.call<StateResponse>("/state");
    return new Map(res.states.map((s) => [s.episodeId, s]));
  }
}
