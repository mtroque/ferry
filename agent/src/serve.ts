/**
 * `ferry-agent serve` - the file server the devices download from.
 *
 * This is the only component that streams bytes, and it only runs while the PC is on.
 * `GET /health` is how a device checks whether the PC is reachable on the home LAN.
 * Video never goes near the internet or cloud storage.
 *
 * It serves video and nothing else now. Artwork used to be served from here, which
 * meant the library looked empty whenever the PC was off; artwork lives on the server
 * instead, and the phone and the tablet draw the full library without the PC.
 *
 * Concurrency is left to Bun: each request opens its own `Bun.file` slice and streams
 * it, so the phone and the tablet pulling different episodes - or the same one - do not
 * contend on anything. There is no shared handle, no cursor and no lock in the request
 * path; the only shared state is the episode-ID index, which is read-only between
 * reindexes.
 */
import { Hono } from "hono";
import { stat } from "node:fs/promises";
import { isEpisodeId } from "@ferry/shared";
import type { AgentConfig } from "./config.js";
import {
  buildIndex,
  indexByEpisodeId,
  loadIndex,
  saveIndex,
  type LibraryEntry,
  type LibraryIndex,
} from "./library.js";
import type { Logger } from "./log.js";
import { statePaths } from "./paths.js";

export const AGENT_VERSION = "1.2.0";

const CONTENT_TYPES: Record<string, string> = {
  ".mkv": "video/x-matroska",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".avi": "video/x-msvideo",
  ".ts": "video/mp2t",
  ".mov": "video/quicktime",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
};

function contentTypeFor(path: string): string {
  const ext = /\.[^./]+$/.exec(path)?.[0].toLowerCase() ?? "";
  return CONTENT_TYPES[ext] ?? "application/octet-stream";
}

export interface ParsedRange {
  start: number;
  end: number;
}

/**
 * Parse a single-range `Range: bytes=…` header against a known size.
 *
 * Returns "unsatisfiable" distinctly from "absent", because a resumed download that
 * asks past the end of the file must get a 416 rather than silently restarting.
 */
export function parseRange(header: string | undefined, size: number): ParsedRange | null | "unsatisfiable" {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return "unsatisfiable";
  const [, startText, endText] = match;

  if (startText === "" && endText === "") return "unsatisfiable";
  if (size <= 0) return "unsatisfiable";
  if (startText === "") {
    // suffix range: last N bytes
    const length = Number(endText);
    if (length <= 0) return "unsatisfiable";
    return { start: Math.max(0, size - length), end: size - 1 };
  }
  const start = Number(startText);
  if (start >= size) return "unsatisfiable";
  const end = endText === "" ? size - 1 : Math.min(Number(endText), size - 1);
  if (end < start) return "unsatisfiable";
  return { start, end };
}

/** Holds the episode-ID index, refreshable without restarting the server. */
export class ServeIndex {
  private entries = new Map<string, LibraryEntry>();
  private builtAt = 0;
  private indexMtimeMs = 0;

  constructor(private readonly config: AgentConfig, private readonly log: Logger) {}

  async load(): Promise<void> {
    const existing = await loadIndex(this.config.stateDir);
    if (existing) {
      this.apply(existing);
      this.indexMtimeMs = await this.readIndexMtime();
      this.log.info(`loaded index: ${this.entries.size} episodes (built ${new Date(existing.builtAt).toISOString()})`);
      return;
    }
    this.log.warn("no index found in the state directory; building one now");
    await this.refresh();
  }

  async refresh(): Promise<number> {
    const { index } = await buildIndex(this.config, { probe: false });
    await saveIndex(this.config.stateDir, index);
    this.apply(index);
    this.indexMtimeMs = await this.readIndexMtime();
    return this.entries.size;
  }

  /**
   * Reload `index.json` if another CLI process (`scan`, `maintain`, `cleanup`) updated
   * it on disk since we last loaded it. Cheap when unchanged (one `stat` call) so the
   * long-running daemon never serves stale paths for hours after a rename or import.
   */
  async reloadIfChanged(): Promise<boolean> {
    const mtimeMs = await this.readIndexMtime();
    if (mtimeMs === 0 || mtimeMs === this.indexMtimeMs) return false;

    const disk = await loadIndex(this.config.stateDir);
    if (!disk) return false;
    this.indexMtimeMs = mtimeMs;
    if (disk.builtAt === this.builtAt) return false;

    this.apply(disk);
    this.log.info(`reloaded index from disk: ${this.entries.size} episodes (built ${new Date(disk.builtAt).toISOString()})`);
    return true;
  }

  private async readIndexMtime(): Promise<number> {
    try {
      return (await stat(statePaths(this.config.stateDir).indexFile)).mtimeMs;
    } catch {
      return 0;
    }
  }

  private apply(index: LibraryIndex): void {
    this.entries = indexByEpisodeId(index);
    this.builtAt = index.builtAt;
  }

  get(episodeId: string): LibraryEntry | undefined {
    return this.entries.get(episodeId);
  }

  get size(): number {
    return this.entries.size;
  }

  get age(): number {
    return this.builtAt;
  }
}

export function createServeApp(config: AgentConfig, index: ServeIndex, log: Logger) {
  const app = new Hono();

  // The phone polls this to decide whether the PC is on. Unauthenticated and cheap.
  app.get("/health", async (c) => {
    await index.reloadIfChanged();
    return c.json({
      ok: true as const,
      service: "ferry-agent",
      version: AGENT_VERSION,
      time: Date.now(),
      episodes: index.size,
      indexBuiltAt: index.age,
    });
  });

  app.get("/files/:episodeId", async (c) => {
    const episodeId = c.req.param("episodeId");
    if (!isEpisodeId(episodeId)) return c.json({ error: "invalid_episode_id" }, 400);

    let entry = index.get(episodeId);
    if (!entry) {
      await index.reloadIfChanged();
      entry = index.get(episodeId);
      if (!entry) return c.json({ error: "unknown_episode" }, 404);
    }

    let info;
    try {
      info = await stat(entry.path);
    } catch {
      // A separate `scan` or `maintain` process may have renamed this file and updated
      // `index.json` on disk; reload once before treating it as missing.
      if (await index.reloadIfChanged()) {
        const refreshed = index.get(episodeId);
        if (refreshed && refreshed.path !== entry.path) {
          entry = refreshed;
          try {
            info = await stat(entry.path);
          } catch {
            // Still missing on disk; fall through to 410.
          }
        }
      }
      if (!info) {
        // The index is a cache; the file may have been deleted by `cleanup` since.
        return c.json({ error: "file_missing", detail: "re-run scan" }, 410);
      }
    }

    const range = parseRange(c.req.header("range"), info.size);
    if (range === "unsatisfiable") {
      return new Response(null, {
        status: 416,
        headers: { "content-range": `bytes */${info.size}`, "accept-ranges": "bytes" },
      });
    }

    const file = Bun.file(entry.path);
    const headers: Record<string, string> = {
      "content-type": contentTypeFor(entry.path),
      "accept-ranges": "bytes",
      // Identity is content-derived, so the ID is a perfect strong validator.
      etag: `"${episodeId}"`,
      "x-ferry-episode-id": episodeId,
      "x-ferry-size": String(info.size),
    };

    if (range === null) {
      headers["content-length"] = String(info.size);
      return new Response(file.stream(), { status: 200, headers });
    }

    headers["content-range"] = `bytes ${range.start}-${range.end}/${info.size}`;
    headers["content-length"] = String(range.end - range.start + 1);
    return new Response(file.slice(range.start, range.end + 1).stream(), { status: 206, headers });
  });

  // Rebuilding the index is the one state-changing call, so it needs the token the
  // agent already shares with the server.
  app.post("/reindex", async (c) => {
    const header = c.req.header("authorization") ?? "";
    if (header !== `Bearer ${config.server.token}`) return c.json({ error: "unauthorized" }, 401);
    const count = await index.refresh();
    log.info(`reindexed on request: ${count} episodes`);
    return c.json({ episodes: count });
  });

  app.notFound((c) => c.json({ error: "not_found" }, 404));
  return app;
}

export interface ServeHandle {
  index: ServeIndex;
  stop: () => void;
}

/**
 * Start the file server and return a handle.
 *
 * Separated from `serve` so `daemon` can run the same server alongside its re-scan
 * timer rather than shelling out to a second process.
 */
export async function startServer(config: AgentConfig, log: Logger): Promise<ServeHandle> {
  const index = new ServeIndex(config, log);
  await index.load();

  const app = createServeApp(config, index, log);
  const server = Bun.serve({
    hostname: config.serve.host,
    port: config.serve.port,
    // A season is tens of gigabytes, and two devices may be pulling at once.
    idleTimeout: 255,
    fetch: app.fetch,
  });

  log.info(`serving ${index.size} episodes on http://${config.serve.host}:${config.serve.port}`);
  log.info(
    `point your Android devices' Media Host URL at http://<this-pc-lan-ip>:${config.serve.port}`,
  );

  return { index, stop: () => void server.stop(true) };
}

/** Block until SIGINT/SIGTERM, then shut down. */
export async function waitForSignal(log: Logger, onStop: () => void): Promise<void> {
  await new Promise<void>((done) => {
    let stopping = false;
    const handlers: Array<readonly ["SIGINT" | "SIGTERM", () => void]> = [];
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      const handler = () => {
        if (stopping) return;
        stopping = true;
        for (const [sig, fn] of handlers) process.off(sig, fn);
        log.info(`${signal}, shutting down`);
        onStop();
        done();
      };
      handlers.push([signal, handler] as const);
      process.once(signal, handler);
    }
  });
}

export async function serve(config: AgentConfig, log: Logger): Promise<void> {
  const handle = await startServer(config, log);
  await waitForSignal(log, handle.stop);
}
