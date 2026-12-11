/**
 * Every database operation ferry performs, written once against the `Db` driver.
 *
 * Two things shape this file beyond the obvious:
 *
 * **Round trips are the cost now, not disk.** On a VPS the database was in-process and
 * a query per episode was free. Over HTTP to Turso it is not, so every operation that
 * touches a set of episodes reads them in one batched `IN (…)` query, merges in
 * JavaScript, and writes back inside one transaction. A full catch-up is a handful of
 * round trips regardless of how many episodes changed.
 *
 * **The merge rules did not move.** They still live in `@ferry/shared/sync.ts` and are
 * still applied inside a single write transaction, so the protocol's guarantees — last
 * write wins by `at`, watched is sticky, a change row only when state actually changes —
 * are unchanged by the hosting switch. That is the whole reason the database had to stay
 * SQLite-shaped.
 */
import {
  MAX_CHANGES_PER_SYNC,
  applyEvent,
  initialState,
  type ArtworkRefs,
  type CatalogEpisode,
  type CatalogEpisodeInput,
  type Device,
  type DeviceRole,
  type EpisodeState,
  type PlaybackPreferences,
  type SyncChange,
  type SyncEvent,
} from "../shared.js";
import {
  asBytes,
  asInt,
  asNullableInt,
  asText,
  type Db,
  type DbExecutor,
  type DbRow,
  type DbValue,
} from "./driver.js";
import { MIGRATIONS, MIGRATIONS_TABLE } from "./schema.js";

export type ChangeKind = "state" | "catalog" | "removed";

/** SQLite's parameter ceiling is far higher, but a short IN list keeps URLs sane. */
const CHUNK = 200;

function chunk<T>(items: T[], size = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function placeholders(count: number): string {
  return new Array(count).fill("?").join(", ");
}

function toState(row: DbRow): EpisodeState {
  return {
    episodeId: asText(row.episode_id),
    positionMs: asInt(row.position_ms),
    durationMs: asInt(row.duration_ms),
    at: asInt(row.at),
    watched: asInt(row.watched) !== 0,
    watchedAt: asNullableInt(row.watched_at),
  };
}

function parseArtwork(raw: DbValue | undefined): ArtworkRefs {
  try {
    const parsed = JSON.parse(asText(raw) || "{}");
    return typeof parsed === "object" && parsed !== null ? (parsed as ArtworkRefs) : {};
  } catch {
    // A corrupt artwork column must not take down a catalog read.
    return {};
  }
}

function toEpisode(row: DbRow): CatalogEpisode {
  return {
    id: asText(row.id),
    show: asText(row.show),
    season: asInt(row.season),
    episode: asInt(row.episode),
    title: asText(row.title),
    sizeBytes: asInt(row.size_bytes),
    durationMs: asNullableInt(row.duration_ms),
    relPath: asText(row.rel_path),
    artwork: parseArtwork(row.artwork),
    availableOnPc: asInt(row.available_on_pc) !== 0,
    removedAt: asNullableInt(row.removed_at),
    updatedAt: asInt(row.updated_at),
  };
}

function toDevice(row: DbRow): Device {
  return {
    id: asText(row.id),
    name: asText(row.name),
    role: asText(row.role) as DeviceRole,
    createdAt: asInt(row.created_at),
    lastSeenAt: asNullableInt(row.last_seen_at),
    revokedAt: asNullableInt(row.revoked_at),
  };
}

export interface DeviceRecord extends Device {
  /** Hex sha256 of the token's secret half. Never leaves the server. */
  tokenHash: string;
}

export interface MigrateReport {
  applied: string[];
  skipped: string[];
}

export class FerryStore {
  constructor(private readonly db: Db) {}

  get kind(): string {
    return this.db.kind;
  }

  close(): Promise<void> {
    return this.db.close();
  }

  // -------------------------------------------------------------------------
  // Migrations
  // -------------------------------------------------------------------------

  /**
   * Apply every migration that has not been applied. Safe to run repeatedly, against
   * a fresh database or one that is already current.
   */
  async migrate(now: number = Date.now()): Promise<MigrateReport> {
    await this.db.execute(MIGRATIONS_TABLE);
    const done = new Set(
      (await this.db.execute("SELECT name FROM _migrations")).rows.map((r) => asText(r.name)),
    );

    const report: MigrateReport = { applied: [], skipped: [] };
    for (const migration of MIGRATIONS) {
      if (done.has(migration.name)) {
        report.skipped.push(migration.name);
        continue;
      }
      // One transaction per migration: a failure half way leaves the name unrecorded,
      // so the next run retries it from the top rather than from the middle.
      await this.db.transaction(async (tx) => {
        for (const statement of migration.statements) await tx.execute(statement);
        await tx.execute("INSERT INTO _migrations (name, applied_at) VALUES (?, ?)", [
          migration.name,
          now,
        ]);
      });
      report.applied.push(migration.name);
    }
    return report;
  }

  // -------------------------------------------------------------------------
  // Change feed
  // -------------------------------------------------------------------------

  async latestSeq(): Promise<number> {
    const result = await this.db.execute("SELECT MAX(seq) AS seq FROM changes");
    const row = result.rows[0];
    return row && row.seq !== null ? asInt(row.seq) : 0;
  }

  /**
   * Changes after `cursor`, newest-per-(episode, kind), carrying resulting state.
   *
   * Bounded: a Vercel function response is capped at 4.5 MB, so at most `limit` changes
   * come back and `hasMore` tells the client to call again. Dropping a superseded row
   * from an earlier page costs nothing because changes carry state, not events — the
   * newer row in a later page is the truth either way.
   */
  async changesSince(
    cursor: number,
    limit: number = MAX_CHANGES_PER_SYNC,
  ): Promise<{ changes: SyncChange[]; cursor: number; hasMore: boolean }> {
    const result = await this.db.execute(
      `SELECT kind, episode_id, MAX(seq) AS seq
         FROM changes
        WHERE seq > ?
     GROUP BY kind, episode_id
     ORDER BY seq ASC
        LIMIT ?`,
      [cursor, limit + 1],
    );

    const rows = result.rows.map((row) => ({
      kind: asText(row.kind) as ChangeKind,
      episodeId: asText(row.episode_id),
      seq: asInt(row.seq),
    }));

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    if (page.length === 0) return { changes: [], cursor, hasMore: false };

    // Materialise in two batched reads rather than one per change row.
    const stateIds = page.filter((r) => r.kind === "state").map((r) => r.episodeId);
    const catalogIds = page.filter((r) => r.kind === "catalog").map((r) => r.episodeId);
    const [states, episodes] = await Promise.all([
      this.statesByIds(stateIds),
      this.episodesByIds(catalogIds),
    ]);

    const changes: SyncChange[] = [];
    for (const row of page) {
      switch (row.kind) {
        case "state": {
          const state = states.get(row.episodeId);
          if (state) changes.push({ seq: row.seq, kind: "state", episodeId: row.episodeId, state });
          break;
        }
        case "catalog": {
          const episode = episodes.get(row.episodeId);
          if (episode) {
            changes.push({ seq: row.seq, kind: "catalog", episodeId: row.episodeId, episode });
          }
          break;
        }
        case "removed":
          changes.push({ seq: row.seq, kind: "removed", episodeId: row.episodeId });
          break;
      }
    }

    // The cursor is the last seq actually considered, not the last one emitted: a row
    // whose episode has since vanished must not be re-fetched for ever.
    return { changes, cursor: page[page.length - 1]!.seq, hasMore };
  }

  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------

  async statesByIds(ids: string[]): Promise<Map<string, EpisodeState>> {
    const out = new Map<string, EpisodeState>();
    for (const batch of chunk(ids)) {
      const result = await this.db.execute(
        `SELECT * FROM state WHERE episode_id IN (${placeholders(batch.length)})`,
        batch,
      );
      for (const row of result.rows) {
        const state = toState(row);
        out.set(state.episodeId, state);
      }
    }
    return out;
  }

  async getState(episodeId: string): Promise<EpisodeState | null> {
    return (await this.statesByIds([episodeId])).get(episodeId) ?? null;
  }

  /** Every episode with any progress or watched row. Used by tests and diagnostics. */
  async allStates(): Promise<EpisodeState[]> {
    const result = await this.db.execute("SELECT * FROM state ORDER BY episode_id");
    return result.rows.map(toState);
  }

  /**
   * Apply a batch of events in one transaction.
   *
   * At most one change row per episode no matter how many events touched it, and no
   * change row at all for an event that changed nothing — otherwise a device
   * re-flushing a stuck queue would inflate every other device's catch-up for ever.
   */
  async applyEvents(
    events: SyncEvent[],
    now: number,
  ): Promise<{ applied: number; ignored: number; touched: string[] }> {
    if (events.length === 0) return { applied: 0, ignored: 0, touched: [] };

    return this.db.transaction(async (tx) => {
      const ids = [...new Set(events.map((e) => e.episodeId))];
      const stored = await this.statesByIdsWith(tx, ids);

      let applied = 0;
      let ignored = 0;
      const merged = new Map<string, EpisodeState>();

      for (const event of events) {
        const current =
          merged.get(event.episodeId) ??
          stored.get(event.episodeId) ??
          initialState(event.episodeId);
        const next = applyEvent(current, event);
        if (next === null) {
          ignored += 1;
          continue;
        }
        merged.set(event.episodeId, next);
        applied += 1;
      }

      for (const state of merged.values()) {
        await tx.execute(
          `INSERT INTO state (episode_id, position_ms, duration_ms, at, watched, watched_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(episode_id) DO UPDATE SET
             position_ms = excluded.position_ms,
             duration_ms = excluded.duration_ms,
             at          = excluded.at,
             watched     = excluded.watched,
             watched_at  = excluded.watched_at`,
          [
            state.episodeId,
            state.positionMs,
            state.durationMs,
            state.at,
            state.watched ? 1 : 0,
            state.watchedAt,
          ],
        );
        await tx.execute("INSERT INTO changes (kind, episode_id, at) VALUES ('state', ?, ?)", [
          state.episodeId,
          now,
        ]);
      }

      return { applied, ignored, touched: [...merged.keys()] };
    });
  }

  private async statesByIdsWith(tx: DbExecutor, ids: string[]): Promise<Map<string, EpisodeState>> {
    const out = new Map<string, EpisodeState>();
    for (const batch of chunk(ids)) {
      const result = await tx.execute(
        `SELECT * FROM state WHERE episode_id IN (${placeholders(batch.length)})`,
        batch,
      );
      for (const row of result.rows) {
        const state = toState(row);
        out.set(state.episodeId, state);
      }
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // Catalog
  // -------------------------------------------------------------------------

  async episodesByIds(ids: string[]): Promise<Map<string, CatalogEpisode>> {
    const out = new Map<string, CatalogEpisode>();
    for (const batch of chunk(ids)) {
      const result = await this.db.execute(
        `SELECT * FROM episodes WHERE id IN (${placeholders(batch.length)})`,
        batch,
      );
      for (const row of result.rows) {
        const episode = toEpisode(row);
        out.set(episode.id, episode);
      }
    }
    return out;
  }

  async getEpisode(id: string): Promise<CatalogEpisode | null> {
    return (await this.episodesByIds([id])).get(id) ?? null;
  }

  async episodeCount(): Promise<number> {
    const result = await this.db.execute("SELECT COUNT(*) AS n FROM episodes");
    return asInt(result.rows[0]?.n ?? 0);
  }

  /** Upsert episodes. Rows whose fields are unchanged emit no change row. */
  async registerEpisodes(
    inputs: CatalogEpisodeInput[],
    now: number,
  ): Promise<{ upserted: number; unchanged: number }> {
    if (inputs.length === 0) return { upserted: 0, unchanged: 0 };

    return this.db.transaction(async (tx) => {
      const existing = await this.episodesByIdsWith(tx, inputs.map((i) => i.id));
      let upserted = 0;
      let unchanged = 0;

      for (const input of inputs) {
        const availableOnPc = input.availableOnPc ?? true;
        const artwork = JSON.stringify(input.artwork ?? {});
        const prior = existing.get(input.id);
        const same =
          prior !== undefined &&
          prior.show === input.show &&
          prior.season === input.season &&
          prior.episode === input.episode &&
          prior.title === input.title &&
          prior.sizeBytes === input.sizeBytes &&
          prior.durationMs === (input.durationMs ?? null) &&
          prior.relPath === input.relPath &&
          JSON.stringify(prior.artwork) === artwork &&
          prior.availableOnPc === availableOnPc &&
          prior.removedAt === null;
        if (same) {
          unchanged += 1;
          continue;
        }

        await tx.execute(
          `INSERT INTO episodes
             (id, show, season, episode, title, size_bytes, duration_ms, rel_path,
              artwork, available_on_pc, removed_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
           ON CONFLICT(id) DO UPDATE SET
             show = excluded.show, season = excluded.season, episode = excluded.episode,
             title = excluded.title, size_bytes = excluded.size_bytes,
             duration_ms = excluded.duration_ms, rel_path = excluded.rel_path,
             artwork = excluded.artwork, available_on_pc = excluded.available_on_pc,
             removed_at = NULL, updated_at = excluded.updated_at`,
          [
            input.id,
            input.show,
            input.season,
            input.episode,
            input.title,
            input.sizeBytes,
            input.durationMs ?? null,
            input.relPath,
            artwork,
            availableOnPc ? 1 : 0,
            now,
          ],
        );
        await tx.execute("INSERT INTO changes (kind, episode_id, at) VALUES ('catalog', ?, ?)", [
          input.id,
          now,
        ]);
        // Update the in-transaction snapshot so duplicate ids in the same batch see
        // the new row instead of emitting duplicate change-feed entries.
        existing.set(input.id, {
          id: input.id,
          show: input.show,
          season: input.season,
          episode: input.episode,
          title: input.title,
          sizeBytes: input.sizeBytes,
          durationMs: input.durationMs ?? null,
          relPath: input.relPath,
          artwork: input.artwork ?? {},
          availableOnPc,
          removedAt: null,
          updatedAt: now,
        });
        upserted += 1;
      }

      return { upserted, unchanged };
    });
  }

  private async episodesByIdsWith(
    tx: DbExecutor,
    ids: string[],
  ): Promise<Map<string, CatalogEpisode>> {
    const out = new Map<string, CatalogEpisode>();
    for (const batch of chunk(ids)) {
      const result = await tx.execute(
        `SELECT * FROM episodes WHERE id IN (${placeholders(batch.length)})`,
        batch,
      );
      for (const row of result.rows) {
        const episode = toEpisode(row);
        out.set(episode.id, episode);
      }
    }
    return out;
  }

  /**
   * Mark episodes removed from the PC. Progress and watched state are never deleted:
   * re-downloading a season later must restore a library that is already correctly
   * marked watched.
   */
  async markRemoved(
    episodeIds: string[],
    now: number,
  ): Promise<{ removed: number; unknown: string[] }> {
    if (episodeIds.length === 0) return { removed: 0, unknown: [] };

    return this.db.transaction(async (tx) => {
      const existing = await this.episodesByIdsWith(tx, episodeIds);
      const unknown: string[] = [];
      let removed = 0;

      for (const id of episodeIds) {
        const prior = existing.get(id);
        if (!prior) {
          unknown.push(id);
          continue;
        }
        if (prior.removedAt !== null && !prior.availableOnPc) continue;
        await tx.execute(
          "UPDATE episodes SET available_on_pc = 0, removed_at = ?, updated_at = ? WHERE id = ?",
          [now, now, id],
        );
        await tx.execute("INSERT INTO changes (kind, episode_id, at) VALUES ('removed', ?, ?)", [
          id,
          now,
        ]);
        existing.set(id, { ...prior, availableOnPc: false, removedAt: now, updatedAt: now });
        removed += 1;
      }

      return { removed, unknown };
    });
  }

  // -------------------------------------------------------------------------
  // Devices
  // -------------------------------------------------------------------------

  async findDevice(id: string): Promise<DeviceRecord | null> {
    const result = await this.db.execute("SELECT * FROM devices WHERE id = ?", [id]);
    const row = result.rows[0];
    return row ? { ...toDevice(row), tokenHash: asText(row.token_hash) } : null;
  }

  async listDevices(): Promise<Device[]> {
    const result = await this.db.execute("SELECT * FROM devices ORDER BY created_at, id");
    return result.rows.map(toDevice);
  }

  /**
   * Create a credential. Fails loudly if the id is taken — including by a revoked
   * device, so a revoked id can never be resurrected by re-enrolling under it.
   */
  async createDevice(input: {
    id: string;
    name: string;
    role: DeviceRole;
    tokenHash: string;
    now: number;
  }): Promise<Device> {
    const result = await this.db.execute(
      `INSERT INTO devices (id, name, role, token_hash, created_at, last_seen_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, NULL, NULL)
       ON CONFLICT(id) DO NOTHING`,
      [input.id, input.name, input.role, input.tokenHash, input.now],
    );
    if (result.rowsAffected === 0) throw new DeviceIdTakenError(input.id);
    return {
      id: input.id,
      name: input.name,
      role: input.role,
      createdAt: input.now,
      lastSeenAt: null,
      revokedAt: null,
    };
  }

  /** Revoking one device never touches another: it is one row, found by id. */
  async revokeDevice(id: string, now: number): Promise<boolean> {
    const result = await this.db.execute(
      "UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
      [now, id],
    );
    return result.rowsAffected > 0;
  }

  async touchDevice(id: string, now: number): Promise<void> {
    await this.db.execute("UPDATE devices SET last_seen_at = ? WHERE id = ?", [now, id]);
  }

  async deviceCount(): Promise<number> {
    const result = await this.db.execute("SELECT COUNT(*) AS n FROM devices");
    return asInt(result.rows[0]?.n ?? 0);
  }

  // -------------------------------------------------------------------------
  // Enrollment
  // -------------------------------------------------------------------------

  async createEnrollCode(input: {
    codeHash: string;
    role: DeviceRole;
    name: string;
    now: number;
    expiresAt: number;
  }): Promise<void> {
    await this.db.execute(
      `INSERT INTO enroll_codes (code_hash, role, name, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?)`,
      [input.codeHash, input.role, input.name, input.now, input.expiresAt],
    );
  }

  /**
   * Claim a code and create the device, atomically.
   *
   * The claim is an `UPDATE … WHERE redeemed_at IS NULL`, so two devices racing on the
   * same code cannot both win — the second sees zero rows affected and is told the code
   * is spent, rather than silently getting a second credential.
   */
  async redeemEnrollCode(input: {
    codeHash: string;
    deviceId: string;
    name: string;
    tokenHash: string;
    now: number;
  }): Promise<{ ok: true; device: Device } | { ok: false; reason: EnrollFailure }> {
    return this.db.transaction(async (tx) => {
      const found = await tx.execute("SELECT * FROM enroll_codes WHERE code_hash = ?", [
        input.codeHash,
      ]);
      const row = found.rows[0];
      if (!row) return { ok: false as const, reason: "unknown" as EnrollFailure };
      if (asNullableInt(row.redeemed_at) !== null) {
        return { ok: false as const, reason: "already_redeemed" as EnrollFailure };
      }
      if (asInt(row.expires_at) < input.now) {
        return { ok: false as const, reason: "expired" as EnrollFailure };
      }

      const taken = await tx.execute("SELECT id FROM devices WHERE id = ?", [input.deviceId]);
      if (taken.rows.length > 0) {
        return { ok: false as const, reason: "device_id_taken" as EnrollFailure };
      }

      const claimed = await tx.execute(
        "UPDATE enroll_codes SET redeemed_at = ?, redeemed_by = ? WHERE code_hash = ? AND redeemed_at IS NULL",
        [input.now, input.deviceId, input.codeHash],
      );
      if (claimed.rowsAffected === 0) {
        return { ok: false as const, reason: "already_redeemed" as EnrollFailure };
      }

      const role = asText(row.role) as DeviceRole;
      const name = input.name.length > 0 ? input.name : asText(row.name);
      await tx.execute(
        `INSERT INTO devices (id, name, role, token_hash, created_at, last_seen_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, NULL, NULL)`,
        [input.deviceId, name, role, input.tokenHash, input.now],
      );

      return {
        ok: true as const,
        device: {
          id: input.deviceId,
          name,
          role,
          createdAt: input.now,
          lastSeenAt: null,
          revokedAt: null,
        },
      };
    });
  }

  /** Housekeeping: drop codes that expired a day ago. Called opportunistically. */
  async pruneEnrollCodes(before: number): Promise<number> {
    const result = await this.db.execute("DELETE FROM enroll_codes WHERE expires_at < ?", [before]);
    return result.rowsAffected;
  }

  // -------------------------------------------------------------------------
  // Artwork
  // -------------------------------------------------------------------------

  /**
   * Store artwork bytes under their own hash.
   *
   * Content-addressed, so storing the same poster twice is a no-op rather than a
   * duplicate — which is what makes one season poster shared by 24 episodes cost one
   * row. The caller has already verified that the hash matches the bytes.
   */
  async putArtwork(input: {
    id: string;
    bytes: Uint8Array;
    contentType: string;
    now: number;
  }): Promise<{ stored: boolean }> {
    const result = await this.db.execute(
      `INSERT INTO artwork (id, bytes, byte_length, content_type, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO NOTHING`,
      [input.id, input.bytes, input.bytes.byteLength, input.contentType, input.now],
    );
    return { stored: result.rowsAffected > 0 };
  }

  async getArtwork(id: string): Promise<{ bytes: Uint8Array; contentType: string } | null> {
    const result = await this.db.execute(
      "SELECT bytes, content_type FROM artwork WHERE id = ?",
      [id],
    );
    const row = result.rows[0];
    if (!row) return null;
    return { bytes: asBytes(row.bytes), contentType: asText(row.content_type) };
  }

  /** Which of these hashes the server does not have. The agent uploads only those. */
  async missingArtwork(ids: string[]): Promise<string[]> {
    const present = new Set<string>();
    for (const batch of chunk(ids)) {
      const result = await this.db.execute(
        `SELECT id FROM artwork WHERE id IN (${placeholders(batch.length)})`,
        batch,
      );
      for (const row of result.rows) present.add(asText(row.id));
    }
    return ids.filter((id) => !present.has(id));
  }

  async artworkStats(): Promise<{ count: number; bytes: number }> {
    const result = await this.db.execute(
      "SELECT COUNT(*) AS n, COALESCE(SUM(byte_length), 0) AS bytes FROM artwork",
    );
    const row = result.rows[0];
    return { count: asInt(row?.n ?? 0), bytes: asInt(row?.bytes ?? 0) };
  }

  // -------------------------------------------------------------------------
  // Playback preferences (cross-device, LWW by updatedAt)
  // -------------------------------------------------------------------------

  async getPlaybackPreferences(): Promise<PlaybackPreferences | null> {
    const result = await this.db.execute(
      "SELECT value, updated_at FROM preferences WHERE key = 'playback'",
    );
    const row = result.rows[0];
    if (!row) return null;
    try {
      const parsed = JSON.parse(asText(row.value)) as Omit<PlaybackPreferences, "updatedAt">;
      return {
        speed: typeof parsed.speed === "number" ? parsed.speed : 1.0,
        audioLang: typeof parsed.audioLang === "string" ? parsed.audioLang : null,
        subtitleLang: typeof parsed.subtitleLang === "string" ? parsed.subtitleLang : null,
        subtitlesEnabled:
          typeof parsed.subtitlesEnabled === "boolean" ? parsed.subtitlesEnabled : null,
        updatedAt: asInt(row.updated_at),
      };
    } catch {
      return null;
    }
  }

  async mergePlaybackPreferences(
    incoming: PlaybackPreferences,
  ): Promise<PlaybackPreferences> {
    return this.db.transaction(async (tx) => {
      const found = await tx.execute(
        "SELECT value, updated_at FROM preferences WHERE key = 'playback'",
      );
      const row = found.rows[0];
      if (row && asInt(row.updated_at) >= incoming.updatedAt) {
        try {
          const parsed = JSON.parse(asText(row.value)) as Omit<PlaybackPreferences, "updatedAt">;
          return {
            speed: typeof parsed.speed === "number" ? parsed.speed : 1.0,
            audioLang: typeof parsed.audioLang === "string" ? parsed.audioLang : null,
            subtitleLang: typeof parsed.subtitleLang === "string" ? parsed.subtitleLang : null,
            subtitlesEnabled:
              typeof parsed.subtitlesEnabled === "boolean" ? parsed.subtitlesEnabled : null,
            updatedAt: asInt(row.updated_at),
          };
        } catch {
          // fall through and overwrite corrupt row
        }
      }
      const payload = JSON.stringify({
        speed: incoming.speed,
        audioLang: incoming.audioLang,
        subtitleLang: incoming.subtitleLang,
        subtitlesEnabled: incoming.subtitlesEnabled,
      });
      await tx.execute(
        `INSERT INTO preferences (key, value, updated_at) VALUES ('playback', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        [payload, incoming.updatedAt],
      );
      return incoming;
    });
  }

  async getAllShowPreferences(): Promise<Record<string, PlaybackPreferences>> {
    const result = await this.db.execute(
      "SELECT key, value, updated_at FROM preferences WHERE key LIKE 'show:%'",
    );
    const out: Record<string, PlaybackPreferences> = {};
    for (const row of result.rows) {
      const key = asText(row.key);
      const show = key.slice("show:".length);
      if (!show) continue;
      try {
        const parsed = JSON.parse(asText(row.value)) as Omit<PlaybackPreferences, "updatedAt">;
        out[show] = {
          speed: typeof parsed.speed === "number" ? parsed.speed : 1.0,
          audioLang: typeof parsed.audioLang === "string" ? parsed.audioLang : null,
          subtitleLang: typeof parsed.subtitleLang === "string" ? parsed.subtitleLang : null,
          subtitlesEnabled:
            typeof parsed.subtitlesEnabled === "boolean" ? parsed.subtitlesEnabled : null,
          updatedAt: asInt(row.updated_at),
        };
      } catch {
        // Ignore corrupt row
      }
    }
    return out;
  }

  async mergeShowPreferences(
    incoming: Record<string, PlaybackPreferences>,
  ): Promise<Record<string, PlaybackPreferences>> {
    const entries = Object.entries(incoming);
    if (entries.length === 0) return this.getAllShowPreferences();

    await this.db.transaction(async (tx) => {
      const existingResult = await tx.execute(
        "SELECT key, updated_at FROM preferences WHERE key LIKE 'show:%'",
      );
      const existingUpdated = new Map<string, number>();
      for (const row of existingResult.rows) {
        existingUpdated.set(asText(row.key), asInt(row.updated_at));
      }

      for (const [show, pref] of entries) {
        const key = `show:${show}`;
        const priorAt = existingUpdated.get(key) ?? -1;
        if (pref.updatedAt <= priorAt) continue;

        const payload = JSON.stringify({
          speed: pref.speed,
          audioLang: pref.audioLang,
          subtitleLang: pref.subtitleLang,
          subtitlesEnabled: pref.subtitlesEnabled,
        });
        await tx.execute(
          `INSERT INTO preferences (key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
          [key, payload, pref.updatedAt],
        );
      }
    });

    return this.getAllShowPreferences();
  }

  // -------------------------------------------------------------------------
  // Rate limiting
  // -------------------------------------------------------------------------

  /**
   * Fixed-window counter, one row per device.
   *
   * A serverless function keeps nothing between invocations, so the counter has to be
   * in the database. A fixed window rather than a sliding one on purpose: it is one
   * upsert and one read per request, and the failure mode of a fixed window — up to
   * twice the limit across a window boundary — is irrelevant for three devices that are
   * meant to be syncing every few minutes.
   */
  async hitRateLimit(
    deviceId: string,
    limit: number,
    now: number,
    windowMs = 60_000,
  ): Promise<{ allowed: boolean; count: number; resetAt: number }> {
    const windowStart = Math.floor(now / windowMs) * windowMs;
    return this.db.transaction(async (tx) => {
      const found = await tx.execute("SELECT * FROM rate_limits WHERE device_id = ?", [deviceId]);
      const row = found.rows[0];
      const inWindow = row !== undefined && asInt(row.window_start) === windowStart;
      const count = inWindow ? asInt(row.count) + 1 : 1;

      await tx.execute(
        `INSERT INTO rate_limits (device_id, window_start, count) VALUES (?, ?, ?)
         ON CONFLICT(device_id) DO UPDATE SET window_start = excluded.window_start, count = excluded.count`,
        [deviceId, windowStart, count],
      );

      return { allowed: count <= limit, count, resetAt: windowStart + windowMs };
    });
  }
}

export type EnrollFailure = "unknown" | "expired" | "already_redeemed" | "device_id_taken";

export class DeviceIdTakenError extends Error {
  constructor(readonly deviceId: string) {
    super(`device id "${deviceId}" is already in use`);
    this.name = "DeviceIdTakenError";
  }
}
