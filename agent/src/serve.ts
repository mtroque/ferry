/**
 * `ferry-agent serve` — the file server the phone downloads from.
 *
 * This is the only component that streams bytes, and it only runs while the PC is on.
 * `GET /health` is how the phone decides whether to enable its download buttons.
 */
import { Hono } from "hono";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { isEpisodeId } from "@ferry/shared";
import type { AgentConfig } from "./config.ts";
import {
  buildIndex,
  indexByEpisodeId,
  loadIndex,
  saveIndex,
  type LibraryEntry,
  type LibraryIndex,
} from "./library.ts";
import type { Logger } from "./log.ts";

export const AGENT_VERSION = "0.1.0";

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

  constructor(private readonly config: AgentConfig, private readonly log: Logger) {}

  async load(): Promise<void> {
    const existing = await loadIndex(this.config.stateDir);
    if (existing) {
      this.apply(existing);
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
    return this.entries.size;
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
  app.get("/health", (c) =>
    c.json({
      ok: true as const,
      service: "ferry-agent",
      version: AGENT_VERSION,
      time: Date.now(),
      episodes: index.size,
      indexBuiltAt: index.age,
    }),
  );

  app.get("/files/:episodeId", async (c) => {
    const episodeId = c.req.param("episodeId");
    if (!isEpisodeId(episodeId)) return c.json({ error: "invalid_episode_id" }, 400);

    const entry = index.get(episodeId);
    if (!entry) return c.json({ error: "unknown_episode" }, 404);

    let info;
    try {
      info = await stat(entry.path);
    } catch {
      // The index is a cache; the file may have been deleted by `cleanup` since.
      return c.json({ error: "file_missing", detail: "re-run scan" }, 410);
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

  app.get("/artwork/:episodeId/:kind", async (c) => {
    const episodeId = c.req.param("episodeId");
    const kind = c.req.param("kind");
    if (!isEpisodeId(episodeId)) return c.json({ error: "invalid_episode_id" }, 400);
    if (kind !== "poster" && kind !== "thumb") return c.json({ error: "unknown_artwork" }, 404);

    const entry = index.get(episodeId);
    const rel = entry?.artwork[kind];
    if (!entry || !rel) return c.json({ error: "no_artwork" }, 404);

    const path = join(entry.libraryRoot, rel);
    const file = Bun.file(path);
    if (!(await file.exists())) return c.json({ error: "no_artwork" }, 404);
    return new Response(file.stream(), {
      headers: { "content-type": contentTypeFor(path), "cache-control": "public, max-age=86400" },
    });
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

export async function serve(config: AgentConfig, log: Logger): Promise<void> {
  const index = new ServeIndex(config, log);
  await index.load();

  const app = createServeApp(config, index, log);
  const server = Bun.serve({
    hostname: config.serve.host,
    port: config.serve.port,
    // A season is tens of gigabytes; the phone downloads one episode at a time.
    idleTimeout: 255,
    fetch: app.fetch,
  });

  log.info(`serving ${index.size} episodes on http://${config.serve.host}:${config.serve.port}`);
  log.info("publish it on the tailnet with: tailscale serve --bg --https 8443 http://127.0.0.1:" + config.serve.port);

  await new Promise<void>((done) => {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.on(signal, () => {
        log.info(`${signal}, shutting down`);
        void server.stop(true);
        done();
      });
    }
  });
}
