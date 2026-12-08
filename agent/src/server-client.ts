/**
 * Client for ferry-server, which now lives on Vercel rather than a VPS.
 *
 * Three things changed with the move, and all three are visible here:
 *
 *   * **Everything is paged or chunked.** A function request and response are both
 *     capped at 4.5 MB, so `registerEpisodes` chunks, `markRemoved` chunks, and the
 *     sync feed is drained in a loop on `hasMore`.
 *   * **The snapshot endpoints are gone.** `GET /catalog` and `GET /state` were
 *     unbounded; `syncAll()` replaces both by draining the same feed the devices use.
 *   * **An optional protection-bypass header.** With Vercel Deployment Protection on,
 *     every request needs `x-vercel-protection-bypass`; without it, nothing is sent.
 *
 * Every call is explicit about failure, because the agent's destructive command
 * (`cleanup`) must delete nothing when the server is unreachable — a thrown error here
 * is the safety mechanism, not an inconvenience.
 */
import {
  MAX_ARTWORK_IDS_PER_QUERY,
  MAX_EPISODES_PER_REGISTER,
  MAX_REMOVED_PER_CALL,
  type CatalogEpisode,
  type CatalogEpisodeInput,
  type CatalogRegisterResponse,
  type CatalogRemovedResponse,
  type Device,
  type DeviceRole,
  type EpisodeState,
  type HealthResponse,
  type SyncEvent,
  type SyncResponse,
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

export interface ServerClientOptions {
  baseUrl: string;
  /** `<deviceId>.<secret>`, from the agent config. Never logged. */
  token: string;
  /** Vercel Deployment Protection bypass secret. Empty means "not enabled". */
  protectionBypass?: string;
  deviceId?: string;
  fetchImpl?: FetchLike;
}

/** A local mirror of the server's catalog and state, drained from the sync feed. */
export interface ServerSnapshot {
  cursor: string;
  episodes: Map<string, CatalogEpisode>;
  states: Map<string, EpisodeState>;
}

export class FerryServerClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly protectionBypass: string;
  private readonly deviceId: string;
  private readonly fetchImpl: FetchLike;

  constructor(options: ServerClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.protectionBypass = options.protectionBypass ?? "";
    this.deviceId = options.deviceId ?? "pc-agent";
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.token}`,
      ...extra,
    };
    // Only sent when Deployment Protection is actually on, so an unprotected deploy
    // is not handed a header it would ignore anyway.
    if (this.protectionBypass.length > 0) {
      headers["x-vercel-protection-bypass"] = this.protectionBypass;
      // Tells Vercel not to set a bypass cookie on the response; this is a CLI, not a
      // browser session.
      headers["x-vercel-set-bypass-cookie"] = "false";
    }
    return headers;
  }

  private async call<T>(
    path: string,
    init?: { method: string; body: unknown },
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const res = await this.fetchImpl(url, {
      method: init?.method ?? "GET",
      headers: this.headers(init ? { "content-type": "application/json" } : {}),
      body: init ? JSON.stringify(init.body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) throw new ServerError(res.status, text, url);
    return (text.length > 0 ? JSON.parse(text) : null) as T;
  }

  // -----------------------------------------------------------------------
  // Health
  // -----------------------------------------------------------------------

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

  // -----------------------------------------------------------------------
  // Catalog
  // -----------------------------------------------------------------------

  /** Chunked to the server's per-call cap; the counts are summed across chunks. */
  async registerEpisodes(episodes: CatalogEpisodeInput[]): Promise<CatalogRegisterResponse> {
    const total: CatalogRegisterResponse = { upserted: 0, unchanged: 0 };
    for (const batch of chunk(episodes, MAX_EPISODES_PER_REGISTER)) {
      const result = await this.call<CatalogRegisterResponse>("/catalog/episodes", {
        method: "POST",
        body: { episodes: batch },
      });
      total.upserted += result.upserted;
      total.unchanged += result.unchanged;
    }
    return total;
  }

  async markRemoved(episodeIds: string[]): Promise<CatalogRemovedResponse> {
    const total: CatalogRemovedResponse = { removed: 0, unknown: [] };
    for (const batch of chunk(episodeIds, MAX_REMOVED_PER_CALL)) {
      const result = await this.call<CatalogRemovedResponse>("/catalog/removed", {
        method: "POST",
        body: { episodeIds: batch },
      });
      total.removed += result.removed;
      total.unknown.push(...result.unknown);
    }
    return total;
  }

  // -----------------------------------------------------------------------
  // Sync
  // -----------------------------------------------------------------------

  sync(cursor: string, events: SyncEvent[] = []): Promise<SyncResponse> {
    return this.call<SyncResponse>("/sync", {
      method: "POST",
      body: { deviceId: this.deviceId, cursor, events },
    });
  }

  /**
   * Drain the feed from `cursor` into a snapshot of catalog and state.
   *
   * This is what replaced `GET /catalog` and `GET /state`. `cleanup` calls it with
   * cursor "0" so its view is complete and freshly fetched — if any page fails the
   * whole call throws and nothing gets deleted.
   */
  async syncAll(from = "0", onPage?: (page: SyncResponse) => void): Promise<ServerSnapshot> {
    const snapshot: ServerSnapshot = { cursor: from, episodes: new Map(), states: new Map() };
    let guard = 0;

    for (;;) {
      const page = await this.sync(snapshot.cursor);
      onPage?.(page);
      for (const change of page.changes) {
        switch (change.kind) {
          case "catalog":
            snapshot.episodes.set(change.episodeId, change.episode);
            break;
          case "removed": {
            const existing = snapshot.episodes.get(change.episodeId);
            // A `removed` row carries no body, so the catalog entry is amended rather
            // than replaced — and is left absent if this page arrived first.
            if (existing) {
              snapshot.episodes.set(change.episodeId, {
                ...existing,
                availableOnPc: false,
                removedAt: existing.removedAt ?? change.seq,
              });
            }
            break;
          }
          case "state":
            snapshot.states.set(change.episodeId, change.state);
            break;
        }
      }
      snapshot.cursor = page.cursor;
      if (!page.hasMore) return snapshot;
      if (++guard > 10_000) throw new Error("sync feed did not terminate");
    }
  }

  // -----------------------------------------------------------------------
  // Artwork
  // -----------------------------------------------------------------------

  /** Which of these artwork hashes the server still needs. */
  async artworkMissing(ids: string[]): Promise<string[]> {
    const missing: string[] = [];
    for (const batch of chunk(ids, MAX_ARTWORK_IDS_PER_QUERY)) {
      const result = await this.call<{ missing: string[] }>("/artwork/missing", {
        method: "POST",
        body: { ids: batch },
      });
      missing.push(...result.missing);
    }
    return missing;
  }

  /** Upload one blob. The server verifies that the bytes hash to `id`. */
  async putArtwork(id: string, bytes: Uint8Array, contentType = "image/jpeg"): Promise<void> {
    const url = `${this.baseUrl}/artwork/${id}`;
    const res = await this.fetchImpl(url, {
      method: "PUT",
      headers: this.headers({ "content-type": contentType }),
      // A fresh, exactly-sized buffer: a view into a larger one would upload the rest
      // of that buffer too, and the server would reject the hash.
      body: new Uint8Array(bytes).buffer as unknown as ArrayBuffer,
    });
    if (!res.ok) throw new ServerError(res.status, await res.text(), url);
  }

  artworkStats(): Promise<{ count: number; bytes: number; budgetBytes: number }> {
    return this.call("/artwork/stats");
  }

  // -----------------------------------------------------------------------
  // Devices and enrollment
  // -----------------------------------------------------------------------

  listDevices(): Promise<{ devices: Device[] }> {
    return this.call("/devices");
  }

  revokeDevice(id: string): Promise<{ revoked: string }> {
    return this.call(`/devices/${encodeURIComponent(id)}/revoke`, { method: "POST", body: {} });
  }

  mintEnrollCode(input: { name?: string; role?: DeviceRole } = {}): Promise<{
    code: string;
    display: string;
    expiresAt: number;
    role: DeviceRole;
  }> {
    return this.call("/enroll/codes", { method: "POST", body: input });
  }
}

function chunk<T>(items: T[], size: number): T[][] {
  if (items.length === 0) return [];
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
