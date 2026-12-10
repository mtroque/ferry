/**
 * Minimal client for qBittorrent's WebUI HTTP API (`/api/v2`).
 *
 * Only implements the three calls `ferry-agent onepace next` needs: optional login,
 * listing existing torrents by infohash (for deduplication), and queueing magnet/torrent
 * URLs. Uses `FetchLike` so tests run completely offline without a live daemon.
 */
import type { FetchLike } from "./server-client.js";

export interface QBittorrentConfig {
  /** Base URL of the qBittorrent Web UI, e.g. `http://127.0.0.1:8080`. */
  url: string;
  /** Optional Web UI username. Empty skips `/api/v2/auth/login` (localhost auth bypass). */
  username: string;
  /** Optional Web UI password. Never logged. */
  password: string;
  /** Default qBittorrent category applied to queued torrents. */
  category: string;
  /** Optional save path override. Empty lets qBittorrent use its own default/category path. */
  savePath: string;
}

export interface QBittorrentTorrent {
  hash: string;
  name: string;
  state: string;
  category: string;
  savePath: string;
}

export interface AddTorrentsOptions {
  urls: string[];
  category?: string;
  savePath?: string;
  tags?: string[];
}

export class QBittorrentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QBittorrentError";
  }
}

export class QBittorrentClient {
  private readonly baseUrl: string;
  private readonly username: string;
  private readonly password: string;
  private readonly fetchImpl: FetchLike;
  private cookie: string | null = null;
  private loggedIn = false;

  constructor(options: {
    url: string;
    username?: string;
    password?: string;
    fetchImpl?: FetchLike;
  }) {
    this.baseUrl = options.url.replace(/\/+$/, "");
    this.username = options.username ?? "";
    this.password = options.password ?? "";
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async ensureAuth(): Promise<void> {
    if (this.loggedIn || (this.username.length === 0 && this.password.length === 0)) {
      return;
    }
    const url = `${this.baseUrl}/api/v2/auth/login`;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          username: this.username,
          password: this.password,
        }).toString(),
      });
    } catch (e) {
      throw new QBittorrentError(
        `cannot reach qBittorrent Web UI at ${this.baseUrl} (${(e as Error).message}). ` +
          `Make sure qBittorrent is running with Web UI enabled (Tools -> Options -> Web UI).`,
      );
    }

    const body = (await res.text()).trim();
    if (!res.ok || body !== "Ok.") {
      throw new QBittorrentError(
        `qBittorrent login failed (HTTP ${res.status}: ${body || "empty response"})`,
      );
    }

    const setCookie = res.headers.get("set-cookie");
    if (setCookie) {
      const sid = /SID=[^;]+/i.exec(setCookie);
      if (sid) this.cookie = sid[0];
    }
    this.loggedIn = true;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return this.cookie ? { cookie: this.cookie, ...extra } : extra;
  }

  private async request(path: string, init?: RequestInit): Promise<Response> {
    await this.ensureAuth();
    const url = `${this.baseUrl}${path}`;
    try {
      const res = await this.fetchImpl(url, {
        ...init,
        headers: this.headers((init?.headers as Record<string, string> | undefined) ?? {}),
      });
      if (res.status === 403) {
        throw new QBittorrentError(
          `qBittorrent rejected the request with HTTP 403 Forbidden. ` +
            `Either enable "Bypass authentication for clients on localhost" in qBittorrent Web UI ` +
            `settings or set qbittorrent.username and qbittorrent.password in agent.json.`,
        );
      }
      return res;
    } catch (e) {
      if (e instanceof QBittorrentError) throw e;
      throw new QBittorrentError(
        `cannot reach qBittorrent Web UI at ${this.baseUrl} (${(e as Error).message}). ` +
          `Make sure qBittorrent is running with Web UI enabled (Tools -> Options -> Web UI).`,
      );
    }
  }

  /** List all torrents currently known to qBittorrent, with infohashes normalized to lowercase. */
  async listTorrents(): Promise<QBittorrentTorrent[]> {
    const res = await this.request("/api/v2/torrents/info");
    if (!res.ok) {
      throw new QBittorrentError(`qBittorrent /api/v2/torrents/info returned HTTP ${res.status}`);
    }
    const raw = (await res.json()) as unknown;
    if (!Array.isArray(raw)) {
      throw new QBittorrentError("qBittorrent /api/v2/torrents/info did not return an array");
    }
    return raw
      .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === "object"))
      .map((t) => ({
        hash: typeof t.hash === "string" ? t.hash.toLowerCase() : "",
        name: typeof t.name === "string" ? t.name : "",
        state: typeof t.state === "string" ? t.state : "",
        category: typeof t.category === "string" ? t.category : "",
        savePath: typeof t.save_path === "string" ? t.save_path : "",
      }))
      .filter((t) => t.hash.length > 0);
  }

  /** Queue one or more magnet links or `.torrent` URLs. */
  async addTorrents(options: AddTorrentsOptions): Promise<void> {
    if (options.urls.length === 0) return;
    const params = new URLSearchParams();
    params.set("urls", options.urls.join("\n"));
    if (options.category && options.category.length > 0) {
      params.set("category", options.category);
    }
    if (options.savePath && options.savePath.length > 0) {
      params.set("savepath", options.savePath);
    }
    if (options.tags && options.tags.length > 0) {
      params.set("tags", options.tags.join(","));
    }

    const res = await this.request("/api/v2/torrents/add", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: params.toString(),
    });
    const body = (await res.text()).trim();
    if (!res.ok || body === "Fails.") {
      throw new QBittorrentError(
        `qBittorrent /api/v2/torrents/add failed (HTTP ${res.status}: ${body || "empty response"})`,
      );
    }
  }
}
