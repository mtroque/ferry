/**
 * The HTTP surface. Hono, no middleware stack beyond auth — the tailnet is the outer
 * wall and there is exactly one user.
 */
import { timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import type { Context, Next } from "hono";
import {
  MAX_EVENTS_PER_SYNC,
  isEpisodeId,
  parseSyncEvent,
  type ApiError,
  type CatalogEpisodeInput,
  type DeviceRole,
  type SyncEvent,
} from "@ferry/shared";
import type { ServerConfig, TokenEntry } from "./config.ts";
import type { FerryDb } from "./db.ts";

export const SERVER_VERSION = "0.1.0";

type Env = { Variables: { device: TokenEntry } };

function err(error: string, detail?: string): ApiError {
  return detail === undefined ? { error } : { error, detail };
}

/**
 * Token lookup with a constant-time comparison. The token set is tiny, so this is
 * about not leaking a token byte-by-byte through response timing rather than about
 * throughput. Length is not hidden, which is fine: all tokens are the same length.
 */
function findToken(tokens: TokenEntry[], presented: string): TokenEntry | undefined {
  const given = Buffer.from(presented, "utf8");
  let found: TokenEntry | undefined;
  for (const entry of tokens) {
    const known = Buffer.from(entry.token, "utf8");
    if (known.length === given.length && timingSafeEqual(known, given)) found = entry;
  }
  return found;
}

export function createApp(db: FerryDb, config: ServerConfig, now: () => number = Date.now) {
  const app = new Hono<Env>();

  // --- health: unauthenticated, so it works as a plain liveness probe ------
  app.get("/health", (c) =>
    c.json({ ok: true as const, service: "ferry-server", version: SERVER_VERSION, time: now() }),
  );

  // --- auth ---------------------------------------------------------------
  const auth = (role: DeviceRole | "any") =>
    async (c: Context<Env>, next: Next) => {
      const header = c.req.header("authorization") ?? "";
      const presented = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
      const entry = presented.length > 0 ? findToken(config.tokens, presented) : undefined;
      if (!entry) return c.json(err("unauthorized"), 401);
      if (role !== "any" && entry.role !== role) {
        return c.json(err("forbidden", `this token has role "${entry.role}"`), 403);
      }
      c.set("device", entry);
      await next();
    };

  app.use("/sync", auth("any"));
  app.use("/catalog", auth("any"));
  app.use("/state", auth("any"));
  app.use("/catalog/episodes", auth("agent"));
  app.use("/catalog/removed", auth("agent"));

  // --- sync ---------------------------------------------------------------
  app.post("/sync", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(err("invalid_body", "body must be JSON"), 400);
    }
    if (typeof body !== "object" || body === null) {
      return c.json(err("invalid_body", "body must be a JSON object"), 400);
    }
    const raw = body as Record<string, unknown>;

    const cursorText = raw.cursor === undefined ? "0" : raw.cursor;
    if (typeof cursorText !== "string" || !/^\d+$/.test(cursorText)) {
      return c.json(err("invalid_cursor", "cursor must be a decimal integer string"), 400);
    }
    const cursor = Number(cursorText);

    if (!Array.isArray(raw.events)) {
      return c.json(err("invalid_body", "events must be an array"), 400);
    }
    if (raw.events.length > MAX_EVENTS_PER_SYNC) {
      return c.json(err("too_many_events", `at most ${MAX_EVENTS_PER_SYNC} events per push`), 413);
    }

    const events: SyncEvent[] = [];
    for (const [i, item] of raw.events.entries()) {
      const parsed = parseSyncEvent(item);
      if (!parsed.ok) return c.json(err("invalid_event", `events[${i}]: ${parsed.detail}`), 400);
      events.push(parsed.value);
    }

    const ts = now();
    db.applyEvents(events, ts);

    return c.json({
      cursor: String(db.latestSeq()),
      serverTime: ts,
      changes: db.changesSince(cursor),
    });
  });

  // --- catalog ------------------------------------------------------------
  app.get("/catalog", (c) => c.json({ episodes: db.allEpisodes() }));
  app.get("/state", (c) => c.json({ states: db.allStates() }));

  app.post("/catalog/episodes", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(err("invalid_body", "body must be JSON"), 400);
    }
    const raw = body as Record<string, unknown>;
    if (!Array.isArray(raw?.episodes)) {
      return c.json(err("invalid_body", "episodes must be an array"), 400);
    }

    const episodes: CatalogEpisodeInput[] = [];
    for (const [i, item] of raw.episodes.entries()) {
      const parsed = parseCatalogEpisode(item);
      if (!parsed.ok) return c.json(err("invalid_episode", `episodes[${i}]: ${parsed.detail}`), 400);
      episodes.push(parsed.value);
    }

    return c.json(db.registerEpisodes(episodes, now()));
  });

  app.post("/catalog/removed", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(err("invalid_body", "body must be JSON"), 400);
    }
    const raw = body as Record<string, unknown>;
    if (!Array.isArray(raw?.episodeIds)) {
      return c.json(err("invalid_body", "episodeIds must be an array"), 400);
    }
    for (const [i, id] of raw.episodeIds.entries()) {
      if (!isEpisodeId(id)) {
        return c.json(err("invalid_episode_id", `episodeIds[${i}] must be 64 lowercase hex chars`), 400);
      }
    }
    return c.json(db.markRemoved(raw.episodeIds as string[], now()));
  });

  app.notFound((c) => c.json(err("not_found"), 404));
  app.onError((e, c) => {
    // The body is never logged: it carries tokens on the way in and state on the way out.
    console.error(`[ferry-server] ${c.req.method} ${c.req.path}: ${e.message}`);
    return c.json(err("internal_error"), 500);
  });

  return app;
}

type Parsed<T> = { ok: true; value: T } | { ok: false; detail: string };

function parseCatalogEpisode(raw: unknown): Parsed<CatalogEpisodeInput> {
  if (typeof raw !== "object" || raw === null) return { ok: false, detail: "must be an object" };
  const o = raw as Record<string, unknown>;
  if (!isEpisodeId(o.id)) return { ok: false, detail: "id must be 64 lowercase hex chars" };
  if (typeof o.show !== "string" || o.show.length === 0) return { ok: false, detail: "show must be a non-empty string" };
  if (!Number.isInteger(o.season) || (o.season as number) < 0) return { ok: false, detail: "season must be a non-negative integer" };
  if (!Number.isInteger(o.episode) || (o.episode as number) < 0) return { ok: false, detail: "episode must be a non-negative integer" };
  if (typeof o.title !== "string" || o.title.length === 0) return { ok: false, detail: "title must be a non-empty string" };
  if (!Number.isInteger(o.sizeBytes) || (o.sizeBytes as number) < 0) return { ok: false, detail: "sizeBytes must be a non-negative integer" };
  if (o.durationMs !== null && o.durationMs !== undefined && !Number.isInteger(o.durationMs)) {
    return { ok: false, detail: "durationMs must be an integer or null" };
  }
  if (typeof o.relPath !== "string" || o.relPath.length === 0) return { ok: false, detail: "relPath must be a non-empty string" };
  if (o.artwork !== undefined && (typeof o.artwork !== "object" || o.artwork === null)) {
    return { ok: false, detail: "artwork must be an object" };
  }
  if (o.availableOnPc !== undefined && typeof o.availableOnPc !== "boolean") {
    return { ok: false, detail: "availableOnPc must be a boolean" };
  }
  return {
    ok: true,
    value: {
      id: o.id,
      show: o.show,
      season: o.season as number,
      episode: o.episode as number,
      title: o.title,
      sizeBytes: o.sizeBytes as number,
      durationMs: (o.durationMs as number | null | undefined) ?? null,
      relPath: o.relPath,
      artwork: (o.artwork as CatalogEpisodeInput["artwork"]) ?? {},
      ...(o.availableOnPc !== undefined ? { availableOnPc: o.availableOnPc } : {}),
    },
  };
}
