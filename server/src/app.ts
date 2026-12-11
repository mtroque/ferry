/**
 * The HTTP surface, runtime-agnostic.
 *
 * `createApp` takes a store and a config and returns a Hono app. It never touches
 * `process`, a filesystem, a port or a platform API, which is what lets the same app
 * object be served by a Vercel function (`api/index.ts`), by Bun on a VPS
 * (`standalone.ts`) and by the tests, with no behavioural difference between them.
 *
 * The endpoint surface shrank in the move. `GET /catalog` and `GET /state` are gone:
 * both were unbounded snapshots, which a 4.5 MB function response cannot promise, and
 * both duplicated what the paged `POST /sync` feed already does from cursor "0". One
 * catch-up path, bounded everywhere.
 */
import { Hono } from "hono";
import type { Context, Next } from "hono";
import {
  ARTWORK_CONTENT_TYPE,
  ARTWORK_LIBRARY_BUDGET_BYTES,
  ARTWORK_MAX_BYTES,
  ENROLL_CODE_TTL_MS,
  MAX_ARTWORK_IDS_PER_QUERY,
  MAX_CHANGES_PER_SYNC,
  MAX_EPISODES_PER_REGISTER,
  MAX_EVENTS_PER_SYNC,
  MAX_JSON_BODY_BYTES,
  MAX_REMOVED_PER_CALL,
  formatEnrollCode,
  isArtworkId,
  isDeviceId,
  isEpisodeId,
  normalizeEnrollCode,
  parseSyncEvent,
  type ApiError,
  type CatalogEpisodeInput,
  type DeviceRole,
  type PlaybackPreferences,
  type SyncEvent,
} from "./shared.js";
import { authenticate, generateEnrollCode, mintCredential, roleAllows, sha256Hex } from "./auth.js";
import type { ServerConfig } from "./config.js";
import { DeviceIdTakenError, type DeviceRecord, type FerryStore } from "./storage/store.js";

export const SERVER_VERSION = "1.2.0";

export type Env = { Variables: { device: DeviceRecord } };

function err(error: string, detail?: string): ApiError {
  return detail === undefined ? { error } : { error, detail };
}

export interface AppOptions {
  now?: () => number;
  /** Where log lines go. Injected so tests can assert nothing secret is written. */
  log?: (line: string) => void;
  /**
   * The Hono instance to register routes on.
   *
   * Exists so a platform entry point can own the construction: Vercel detects the
   * framework by finding an entry file that imports `hono` itself, and an entry whose
   * only `hono` reference was a decorative unused import is an entry someone deletes a
   * line from and breaks the deploy. Passing the instance in makes the import load
   * bearing. Everything else about the app is identical either way.
   */
  app?: Hono<Env>;
}

export function createApp(store: FerryStore, config: ServerConfig, options: AppOptions = {}) {
  const now = options.now ?? Date.now;
  const log = options.log ?? ((line: string) => console.log(line));
  const app = options.app ?? new Hono<Env>();

  // -----------------------------------------------------------------------
  // Health — unauthenticated, so it is usable as a plain liveness probe.
  //
  // It is also the one route a stranger can reach, so it says as little as possible:
  // the storage backend is named only for an authenticated caller, because "which
  // database host is this deploy pointed at" is operator information.
  // -----------------------------------------------------------------------
  app.get("/health", (c) =>
    c.json({ ok: true as const, service: "ferry-server", version: SERVER_VERSION, time: now() }),
  );

  // -----------------------------------------------------------------------
  // Body cap, before anything parses
  // -----------------------------------------------------------------------

  /**
   * Read a JSON body with a hard ceiling.
   *
   * `content-length` is checked first because rejecting on the header is free, and the
   * decoded length is checked afterwards because the header is a claim, not a fact.
   */
  async function readJson(
    c: Context<Env>,
    limit = MAX_JSON_BODY_BYTES,
  ): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
    const declared = Number(c.req.header("content-length") ?? "");
    if (Number.isFinite(declared) && declared > limit) {
      return { ok: false, response: c.json(err("body_too_large", `at most ${limit} bytes`), 413) };
    }
    let text: string;
    try {
      text = await c.req.text();
    } catch {
      return { ok: false, response: c.json(err("invalid_body", "could not read body"), 400) };
    }
    if (Buffer.byteLength(text, "utf8") > limit) {
      return { ok: false, response: c.json(err("body_too_large", `at most ${limit} bytes`), 413) };
    }
    try {
      return { ok: true, value: JSON.parse(text) };
    } catch {
      return { ok: false, response: c.json(err("invalid_body", "body must be JSON"), 400) };
    }
  }

  // -----------------------------------------------------------------------
  // Rate limiting
  // -----------------------------------------------------------------------

  async function enforceRate(c: Context<Env>, key: string): Promise<Response | null> {
    const hit = await store.hitRateLimit(key, config.rateLimitPerMinute, now());
    if (hit.allowed) return null;
    log(`[ferry-server] rate limited ${key} (${hit.count} in window)`);
    return c.json(err("rate_limited", "too many requests"), 429, {
      "retry-after": String(Math.max(1, Math.ceil((hit.resetAt - now()) / 1000))),
    });
  }

  /** Client address for rate-limiting unauthenticated routes. */
  function clientKey(c: Context<Env>): string {
    // Prefer platform-sanitized headers over x-forwarded-for, whose leftmost entry is
    // client-spoofable behind most reverse proxies.
    const vercelIp = c.req.header("x-vercel-forwarded-for")?.split(",")[0]?.trim();
    const realIp = c.req.header("x-real-ip")?.trim();
    const forwarded = c.req.header("x-forwarded-for") ?? "";
    const first = forwarded.split(",")[0]?.trim() ?? "";
    return `ip:${vercelIp || realIp || first || "unknown"}`;
  }

  // -----------------------------------------------------------------------
  // Auth middleware
  // -----------------------------------------------------------------------

  const auth = (required: DeviceRole | "any") =>
    async (c: Context<Env>, next: Next) => {
      const result = await authenticate(store, c.req.header("authorization"));
      if (!result.ok) {
        // The reason is logged, never returned: a caller learns only "401".
        log(`[ferry-server] 401 ${c.req.method} ${c.req.path} (${result.reason})`);
        return c.json(err("unauthorized"), 401);
      }
      const device = result.device;

      // Rate limited per device, so one chatty device cannot starve the others and a
      // leaked credential cannot be used to hammer the endpoint.
      const limited = await enforceRate(c, device.id);
      if (limited) return limited;

      if (!roleAllows(device.role, required)) {
        log(`[ferry-server] 403 ${c.req.method} ${c.req.path} device=${device.id}`);
        return c.json(err("forbidden", `this credential has role "${device.role}"`), 403);
      }

      c.set("device", device);
      await next();
      // Await rather than fire-and-forget: Vercel freezes serverless functions as soon
      // as the response finishes, which otherwise aborts unawaited Turso writes.
      try {
        await store.touchDevice(device.id, now());
      } catch {
        // Non-fatal: failing to stamp last_seen_at should not break the device's request.
      }
    };

  // -----------------------------------------------------------------------
  // Sync
  // -----------------------------------------------------------------------

  app.post("/sync", auth("device"), async (c) => {
    const body = await readJson(c);
    if (!body.ok) return body.response;
    if (typeof body.value !== "object" || body.value === null || Array.isArray(body.value)) {
      return c.json(err("invalid_body", "body must be a JSON object"), 400);
    }
    const raw = body.value as Record<string, unknown>;

    const cursorText = raw.cursor === undefined ? "0" : raw.cursor;
    if (typeof cursorText !== "string" || !/^\d{1,19}$/.test(cursorText)) {
      return c.json(err("invalid_cursor", "cursor must be a decimal integer string"), 400);
    }
    const cursor = Number(cursorText);
    if (!Number.isSafeInteger(cursor)) {
      return c.json(err("invalid_cursor", "cursor out of range"), 400);
    }

    const events = raw.events ?? [];
    if (!Array.isArray(events)) {
      return c.json(err("invalid_body", "events must be an array"), 400);
    }
    if (events.length > MAX_EVENTS_PER_SYNC) {
      return c.json(err("too_many_events", `at most ${MAX_EVENTS_PER_SYNC} events per push`), 413);
    }

    const parsed: SyncEvent[] = [];
    for (const [i, item] of events.entries()) {
      const result = parseSyncEvent(item);
      if (!result.ok) return c.json(err("invalid_event", `events[${i}]: ${result.detail}`), 400);
      parsed.push(result.value);
    }

    let incomingPrefs: PlaybackPreferences | null = null;
    if (raw.preferences !== undefined && raw.preferences !== null) {
      const parsedPrefs = parsePlaybackPreferences(raw.preferences);
      if (!parsedPrefs.ok) {
        return c.json(err("invalid_preferences", parsedPrefs.detail), 400);
      }
      incomingPrefs = parsedPrefs.value;
    }

    let incomingShowPrefs: Record<string, PlaybackPreferences> | null = null;
    if (raw.showPreferences !== undefined && raw.showPreferences !== null) {
      const parsedShowPrefs = parseShowPlaybackPreferences(raw.showPreferences);
      if (!parsedShowPrefs.ok) {
        return c.json(err("invalid_show_preferences", parsedShowPrefs.detail), 400);
      }
      incomingShowPrefs = parsedShowPrefs.value;
    }

    const ts = now();
    // One transaction for the whole batch: partial application never happens.
    await store.applyEvents(parsed, ts);

    const preferences = incomingPrefs
      ? await store.mergePlaybackPreferences(incomingPrefs)
      : await store.getPlaybackPreferences();

    const showPreferences = incomingShowPrefs
      ? await store.mergeShowPreferences(incomingShowPrefs)
      : await store.getAllShowPreferences();

    const page = await store.changesSince(cursor, MAX_CHANGES_PER_SYNC);
    return c.json({
      cursor: String(page.cursor),
      serverTime: ts,
      changes: page.changes,
      hasMore: page.hasMore,
      ...(preferences ? { preferences } : {}),
      ...(Object.keys(showPreferences).length > 0 ? { showPreferences } : {}),
    });
  });

  // -----------------------------------------------------------------------
  // Catalog (agent only)
  // -----------------------------------------------------------------------

  app.post("/catalog/episodes", auth("agent"), async (c) => {
    const body = await readJson(c);
    if (!body.ok) return body.response;
    const raw = body.value as Record<string, unknown>;
    if (!Array.isArray(raw?.episodes)) {
      return c.json(err("invalid_body", "episodes must be an array"), 400);
    }
    if (raw.episodes.length > MAX_EPISODES_PER_REGISTER) {
      return c.json(
        err("too_many_episodes", `at most ${MAX_EPISODES_PER_REGISTER} episodes per call`),
        413,
      );
    }

    const episodes: CatalogEpisodeInput[] = [];
    for (const [i, item] of raw.episodes.entries()) {
      const result = parseCatalogEpisode(item);
      if (!result.ok) return c.json(err("invalid_episode", `episodes[${i}]: ${result.detail}`), 400);
      episodes.push(result.value);
    }

    return c.json(await store.registerEpisodes(episodes, now()));
  });

  app.post("/catalog/removed", auth("agent"), async (c) => {
    const body = await readJson(c);
    if (!body.ok) return body.response;
    const raw = body.value as Record<string, unknown>;
    if (!Array.isArray(raw?.episodeIds)) {
      return c.json(err("invalid_body", "episodeIds must be an array"), 400);
    }
    if (raw.episodeIds.length > MAX_REMOVED_PER_CALL) {
      return c.json(err("too_many_ids", `at most ${MAX_REMOVED_PER_CALL} ids per call`), 413);
    }
    for (const [i, id] of raw.episodeIds.entries()) {
      if (!isEpisodeId(id)) {
        return c.json(
          err("invalid_episode_id", `episodeIds[${i}] must be 64 lowercase hex chars`),
          400,
        );
      }
    }
    return c.json(await store.markRemoved(raw.episodeIds as string[], now()));
  });

  // -----------------------------------------------------------------------
  // Artwork
  //
  // Content-addressed: the id *is* the sha256 of the bytes, so the server verifies the
  // upload against its own name and a corrupted transfer cannot be stored under a good
  // hash. Reads are authenticated like everything else — the brief allows artwork in
  // the cloud "behind solid auth", not in public.
  // -----------------------------------------------------------------------

  app.get("/artwork/stats", auth("device"), async (c) => {
    const stats = await store.artworkStats();
    return c.json({ ...stats, budgetBytes: ARTWORK_LIBRARY_BUDGET_BYTES });
  });

  app.post("/artwork/missing", auth("agent"), async (c) => {
    const body = await readJson(c);
    if (!body.ok) return body.response;
    const raw = body.value as Record<string, unknown>;
    if (!Array.isArray(raw?.ids)) return c.json(err("invalid_body", "ids must be an array"), 400);
    if (raw.ids.length > MAX_ARTWORK_IDS_PER_QUERY) {
      return c.json(err("too_many_ids", `at most ${MAX_ARTWORK_IDS_PER_QUERY} ids per call`), 413);
    }
    for (const [i, id] of raw.ids.entries()) {
      if (!isArtworkId(id)) {
        return c.json(err("invalid_artwork_id", `ids[${i}] must be 64 lowercase hex chars`), 400);
      }
    }
    return c.json({ missing: await store.missingArtwork(raw.ids as string[]) });
  });

  app.get("/artwork/:id", auth("device"), async (c) => {
    const id = c.req.param("id");
    if (!isArtworkId(id)) return c.json(err("invalid_artwork_id"), 400);
    const found = await store.getArtwork(id);
    if (!found) return c.json(err("not_found"), 404);
    // Copied into a right-sized ArrayBuffer: a driver may hand back a view into a
    // larger buffer, and sending that would leak whatever else is in it.
    const body = new Uint8Array(found.bytes).buffer;
    return c.body(body, 200, {
      "content-type": found.contentType,
      "content-length": String(found.bytes.byteLength),
      etag: `"${id}"`,
      // The bytes under a hash can never change, so this is safe for ever and the
      // devices never revalidate.
      "cache-control": "private, max-age=31536000, immutable",
    });
  });

  app.put("/artwork/:id", auth("agent"), async (c) => {
    const id = c.req.param("id");
    if (!isArtworkId(id)) return c.json(err("invalid_artwork_id"), 400);

    const declared = Number(c.req.header("content-length") ?? "");
    if (Number.isFinite(declared) && declared > ARTWORK_MAX_BYTES) {
      return c.json(err("artwork_too_large", `at most ${ARTWORK_MAX_BYTES} bytes`), 413);
    }

    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await c.req.arrayBuffer());
    } catch {
      return c.json(err("invalid_body", "could not read body"), 400);
    }
    if (bytes.byteLength === 0) return c.json(err("invalid_body", "empty artwork"), 400);
    if (bytes.byteLength > ARTWORK_MAX_BYTES) {
      return c.json(err("artwork_too_large", `at most ${ARTWORK_MAX_BYTES} bytes`), 413);
    }
    // The upload has to match its own name.
    if (sha256Hex(bytes) !== id) {
      return c.json(err("artwork_hash_mismatch", "body does not hash to the given id"), 400);
    }

    const result = await store.putArtwork({
      id,
      bytes,
      contentType: ARTWORK_CONTENT_TYPE,
      now: now(),
    });
    return c.json({ id, stored: result.stored, bytes: bytes.byteLength });
  });

  // -----------------------------------------------------------------------
  // Enrollment
  //
  // The agent mints a short one-time code and prints it; the device redeems it for its
  // own long-lived credential. The redeem route is necessarily unauthenticated — the
  // code *is* the credential — so it is rate limited by client address, single-use,
  // and expires in 15 minutes.
  // -----------------------------------------------------------------------

  app.post("/enroll/codes", auth("agent"), async (c) => {
    const body = await readJson(c);
    if (!body.ok) return body.response;
    const raw = (body.value ?? {}) as Record<string, unknown>;

    const role: DeviceRole = raw.role === "agent" ? "agent" : "device";
    const name = typeof raw.name === "string" ? raw.name.slice(0, 64) : "";

    const code = generateEnrollCode();
    const ts = now();
    await store.createEnrollCode({
      codeHash: sha256Hex(code),
      role,
      name,
      now: ts,
      expiresAt: ts + ENROLL_CODE_TTL_MS,
    });
    // Opportunistic housekeeping: yesterday's expired codes are of no use to anyone.
    try {
      await store.pruneEnrollCodes(ts - 24 * 60 * 60 * 1000);
    } catch {
      // Non-fatal housekeeping.
    }

    // The only time the code exists in a response. It is not stored in plaintext.
    return c.json({ code, display: formatEnrollCode(code), expiresAt: ts + ENROLL_CODE_TTL_MS, role });
  });

  app.post("/enroll/redeem", async (c) => {
    const limited = await enforceRate(c, clientKey(c));
    if (limited) return limited;

    const body = await readJson(c, 4096);
    if (!body.ok) return body.response;
    const raw = (body.value ?? {}) as Record<string, unknown>;

    const code = typeof raw.code === "string" ? normalizeEnrollCode(raw.code) : null;
    if (code === null) return c.json(err("invalid_code", "code is not a valid enrollment code"), 400);
    if (!isDeviceId(raw.deviceId)) {
      return c.json(
        err("invalid_device_id", "deviceId must be 3-32 chars of a-z, 0-9 and dashes"),
        400,
      );
    }
    const deviceId = raw.deviceId;
    const name = typeof raw.name === "string" ? raw.name.slice(0, 64) : "";

    const credential = mintCredential(deviceId);
    const result = await store.redeemEnrollCode({
      codeHash: sha256Hex(code),
      deviceId,
      name,
      tokenHash: credential.tokenHash,
      now: now(),
    });

    if (!result.ok) {
      log(`[ferry-server] enrollment refused for ${deviceId}: ${result.reason}`);
      // "unknown" and "already_redeemed" are deliberately one message: a caller must
      // not be able to probe which codes exist.
      const status = result.reason === "device_id_taken" ? 409 : 400;
      const detail =
        result.reason === "device_id_taken"
          ? "that device id is already in use"
          : "the code is unknown, already used, or expired";
      return c.json(err("enrollment_failed", detail), status);
    }

    log(`[ferry-server] enrolled ${deviceId} as ${result.device.role}`);
    return c.json({ token: credential.token, device: result.device }, 201);
  });

  // -----------------------------------------------------------------------
  // Devices (agent only)
  // -----------------------------------------------------------------------

  app.get("/devices", auth("agent"), async (c) => c.json({ devices: await store.listDevices() }));

  app.post("/devices/:id/revoke", auth("agent"), async (c) => {
    const id = c.req.param("id");
    if (!isDeviceId(id)) return c.json(err("invalid_device_id"), 400);
    const device = c.get("device");
    if (device.id === id) {
      // Revoking the credential you are holding locks you out of the endpoint that
      // revokes credentials. Refusing is kinder than honouring it.
      return c.json(err("refused", "a device cannot revoke its own credential"), 400);
    }
    const revoked = await store.revokeDevice(id, now());
    if (!revoked) return c.json(err("not_found", "no such active device"), 404);
    log(`[ferry-server] revoked ${id}`);
    return c.json({ revoked: id });
  });

  // -----------------------------------------------------------------------
  // Errors
  // -----------------------------------------------------------------------

  app.notFound((c) => c.json(err("not_found"), 404));

  app.onError((e, c) => {
    if (e instanceof DeviceIdTakenError) {
      return c.json(err("device_id_taken", "that device id is already in use"), 409);
    }
    // The message, never the stack, and never the body: the body carries credentials
    // on the way in and state on the way out.
    log(`[ferry-server] 500 ${c.req.method} ${c.req.path}: ${e.message}`);
    return c.json(err("internal_error"), 500);
  });

  return app;
}

type Parsed<T> = { ok: true; value: T } | { ok: false; detail: string };

function parsePlaybackPreferences(raw: unknown): Parsed<PlaybackPreferences> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ok: false, detail: "must be an object" };
  const o = raw as Record<string, unknown>;
  if (typeof o.speed !== "number" || !Number.isFinite(o.speed) || o.speed < 0.25 || o.speed > 4.0) {
    return { ok: false, detail: "speed must be a number in 0.25..4.0" };
  }
  if (o.audioLang !== null && o.audioLang !== undefined && (typeof o.audioLang !== "string" || o.audioLang.length > 32)) {
    return { ok: false, detail: "audioLang must be a string (<=32 chars) or null" };
  }
  if (o.subtitleLang !== null && o.subtitleLang !== undefined && (typeof o.subtitleLang !== "string" || o.subtitleLang.length > 32)) {
    return { ok: false, detail: "subtitleLang must be a string (<=32 chars) or null" };
  }
  if (o.subtitlesEnabled !== null && o.subtitlesEnabled !== undefined && typeof o.subtitlesEnabled !== "boolean") {
    return { ok: false, detail: "subtitlesEnabled must be a boolean or null" };
  }
  if (typeof o.updatedAt !== "number" || !Number.isSafeInteger(o.updatedAt) || o.updatedAt < 0) {
    return { ok: false, detail: "updatedAt must be a non-negative integer" };
  }
  return {
    ok: true,
    value: {
      speed: o.speed,
      audioLang: typeof o.audioLang === "string" && o.audioLang.trim().length > 0 ? o.audioLang.trim() : null,
      subtitleLang: typeof o.subtitleLang === "string" && o.subtitleLang.trim().length > 0 ? o.subtitleLang.trim() : null,
      subtitlesEnabled: typeof o.subtitlesEnabled === "boolean" ? o.subtitlesEnabled : null,
      updatedAt: o.updatedAt,
    },
  };
}

function parseShowPlaybackPreferences(
  raw: unknown,
): Parsed<Record<string, PlaybackPreferences>> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, detail: "showPreferences must be an object" };
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > 500) {
    return { ok: false, detail: "at most 500 shows in showPreferences" };
  }
  const out: Record<string, PlaybackPreferences> = {};
  for (const [show, value] of entries) {
    if (show.length === 0 || show.length > 200) {
      return { ok: false, detail: "show key must be 1..200 chars" };
    }
    const parsed = parsePlaybackPreferences(value);
    if (!parsed.ok) {
      return { ok: false, detail: `showPreferences[${show}]: ${parsed.detail}` };
    }
    out[show] = parsed.value;
  }
  return { ok: true, value: out };
}

function parseCatalogEpisode(raw: unknown): Parsed<CatalogEpisodeInput> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ok: false, detail: "must be an object" };
  const o = raw as Record<string, unknown>;
  if (!isEpisodeId(o.id)) return { ok: false, detail: "id must be 64 lowercase hex chars" };
  if (typeof o.show !== "string" || o.show.length === 0 || o.show.length > 200) {
    return { ok: false, detail: "show must be a non-empty string under 200 chars" };
  }
  if (!Number.isInteger(o.season) || (o.season as number) < 0 || (o.season as number) > 10_000) {
    return { ok: false, detail: "season must be an integer in 0..10000" };
  }
  if (!Number.isInteger(o.episode) || (o.episode as number) < 0 || (o.episode as number) > 100_000) {
    return { ok: false, detail: "episode must be an integer in 0..100000" };
  }
  if (typeof o.title !== "string" || o.title.length === 0 || o.title.length > 500) {
    return { ok: false, detail: "title must be a non-empty string under 500 chars" };
  }
  if (!Number.isSafeInteger(o.sizeBytes) || (o.sizeBytes as number) < 0) {
    return { ok: false, detail: "sizeBytes must be a non-negative integer" };
  }
  if (
    o.durationMs !== null &&
    o.durationMs !== undefined &&
    (!Number.isSafeInteger(o.durationMs) || (o.durationMs as number) < 0)
  ) {
    return { ok: false, detail: "durationMs must be a non-negative integer or null" };
  }
  if (typeof o.relPath !== "string" || o.relPath.length === 0 || o.relPath.length > 1024) {
    return { ok: false, detail: "relPath must be a non-empty string under 1024 chars" };
  }

  // Artwork references are content hashes now, so they are validated as such rather
  // than accepted as free-form strings.
  const artwork: CatalogEpisodeInput["artwork"] = {};
  if (o.artwork !== undefined) {
    if (typeof o.artwork !== "object" || o.artwork === null || Array.isArray(o.artwork)) {
      return { ok: false, detail: "artwork must be an object" };
    }
    for (const kind of ["poster", "thumb", "still"] as const) {
      const value = (o.artwork as Record<string, unknown>)[kind];
      if (value === undefined || value === null) continue;
      if (!isArtworkId(value)) {
        return { ok: false, detail: `artwork.${kind} must be a sha256 artwork id` };
      }
      artwork[kind] = value;
    }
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
      artwork,
      ...(o.availableOnPc !== undefined ? { availableOnPc: o.availableOnPc } : {}),
    },
  };
}
