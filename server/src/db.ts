/**
 * All SQLite access. The server stores state and a catalog; it never stores media.
 *
 * The change feed is one `INTEGER PRIMARY KEY AUTOINCREMENT` table, which is why the
 * sync cursor can be "the last seq you saw". Rows are appended only when state actually
 * changes, and a catch-up collapses to the newest row per (episode, kind) — so a phone
 * that has been offline for a week pays for the number of changed episodes, not for how
 * chatty any device was.
 */
import { Database } from "bun:sqlite";
import {
  applyEvent,
  initialState,
  type CatalogEpisode,
  type CatalogEpisodeInput,
  type EpisodeState,
  type SyncChange,
  type SyncEvent,
} from "@ferry/shared";

export type ChangeKind = "state" | "catalog" | "removed";

interface EpisodeRow {
  id: string;
  show: string;
  season: number;
  episode: number;
  title: string;
  size_bytes: number;
  duration_ms: number | null;
  rel_path: string;
  artwork: string;
  available_on_pc: number;
  removed_at: number | null;
  updated_at: number;
}

interface StateRow {
  episode_id: string;
  position_ms: number;
  duration_ms: number;
  at: number;
  watched: number;
  watched_at: number | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS episodes (
  id              TEXT    PRIMARY KEY,
  show            TEXT    NOT NULL,
  season          INTEGER NOT NULL,
  episode         INTEGER NOT NULL,
  title           TEXT    NOT NULL,
  size_bytes      INTEGER NOT NULL,
  duration_ms     INTEGER,
  rel_path        TEXT    NOT NULL,
  artwork         TEXT    NOT NULL DEFAULT '{}',
  available_on_pc INTEGER NOT NULL DEFAULT 1,
  removed_at      INTEGER,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS episodes_show_season ON episodes (show, season, episode);

-- Playback state. Deliberately separate from episodes: deleting media never deletes
-- state, and state may exist for an episode the catalog has not seen yet.
CREATE TABLE IF NOT EXISTS state (
  episode_id  TEXT    PRIMARY KEY,
  position_ms INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  at          INTEGER NOT NULL,
  watched     INTEGER NOT NULL DEFAULT 0,
  watched_at  INTEGER
);

CREATE TABLE IF NOT EXISTS changes (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT    NOT NULL,
  episode_id TEXT    NOT NULL,
  at         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS changes_episode ON changes (episode_id, kind);
`;

function toState(row: StateRow): EpisodeState {
  return {
    episodeId: row.episode_id,
    positionMs: row.position_ms,
    durationMs: row.duration_ms,
    at: row.at,
    watched: row.watched !== 0,
    watchedAt: row.watched_at,
  };
}

function toEpisode(row: EpisodeRow): CatalogEpisode {
  return {
    id: row.id,
    show: row.show,
    season: row.season,
    episode: row.episode,
    title: row.title,
    sizeBytes: row.size_bytes,
    durationMs: row.duration_ms,
    relPath: row.rel_path,
    artwork: JSON.parse(row.artwork),
    availableOnPc: row.available_on_pc !== 0,
    removedAt: row.removed_at,
    updatedAt: row.updated_at,
  };
}

export class FerryDb {
  readonly db: Database;

  constructor(path: string) {
    this.db = new Database(path, { create: true });
    if (path !== ":memory:") {
      // WAL + NORMAL: the worst case is losing the last few seconds of progress on a
      // hard kill, against a real write-rate gain on a cheap VPS disk.
      this.db.exec("PRAGMA journal_mode = WAL");
      this.db.exec("PRAGMA synchronous = NORMAL");
    }
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  // -------------------------------------------------------------------------
  // Change feed
  // -------------------------------------------------------------------------

  private recordChange(kind: ChangeKind, episodeId: string, now: number): void {
    this.db
      .query("INSERT INTO changes (kind, episode_id, at) VALUES (?, ?, ?)")
      .run(kind, episodeId, now);
  }

  latestSeq(): number {
    const row = this.db.query<{ seq: number | null }, []>("SELECT MAX(seq) AS seq FROM changes").get();
    return row?.seq ?? 0;
  }

  /**
   * Changes after `cursor`, newest-per-(episode, kind), materialised from the current
   * rows. Carrying resulting state rather than the event log is what makes replay
   * idempotent — a client applies them in `seq` order and stops thinking about merges.
   */
  changesSince(cursor: number): SyncChange[] {
    const rows = this.db
      .query<{ kind: ChangeKind; episode_id: string; seq: number }, [number]>(
        `SELECT kind, episode_id, MAX(seq) AS seq
           FROM changes
          WHERE seq > ?
       GROUP BY kind, episode_id
       ORDER BY seq ASC`,
      )
      .all(cursor);

    const out: SyncChange[] = [];
    for (const row of rows) {
      switch (row.kind) {
        case "state": {
          const state = this.getState(row.episode_id);
          if (state) out.push({ seq: row.seq, kind: "state", episodeId: row.episode_id, state });
          break;
        }
        case "catalog": {
          const episode = this.getEpisode(row.episode_id);
          if (episode) out.push({ seq: row.seq, kind: "catalog", episodeId: row.episode_id, episode });
          break;
        }
        case "removed":
          out.push({ seq: row.seq, kind: "removed", episodeId: row.episode_id });
          break;
      }
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------

  getState(episodeId: string): EpisodeState | null {
    const row = this.db
      .query<StateRow, [string]>("SELECT * FROM state WHERE episode_id = ?")
      .get(episodeId);
    return row ? toState(row) : null;
  }

  allStates(): EpisodeState[] {
    return this.db
      .query<StateRow, []>("SELECT * FROM state ORDER BY episode_id")
      .all()
      .map(toState);
  }

  private putState(state: EpisodeState): void {
    this.db
      .query(
        `INSERT INTO state (episode_id, position_ms, duration_ms, at, watched, watched_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(episode_id) DO UPDATE SET
           position_ms = excluded.position_ms,
           duration_ms = excluded.duration_ms,
           at          = excluded.at,
           watched     = excluded.watched,
           watched_at  = excluded.watched_at`,
      )
      .run(
        state.episodeId,
        state.positionMs,
        state.durationMs,
        state.at,
        state.watched ? 1 : 0,
        state.watchedAt,
      );
  }

  /**
   * Apply a batch of events in one transaction. At most one change row per episode,
   * no matter how many events in the batch touched it.
   */
  applyEvents(events: SyncEvent[], now: number): { applied: number; ignored: number; touched: string[] } {
    let applied = 0;
    let ignored = 0;
    const touched = new Set<string>();

    this.db.transaction(() => {
      const cache = new Map<string, EpisodeState>();
      for (const ev of events) {
        const current =
          cache.get(ev.episodeId) ?? this.getState(ev.episodeId) ?? initialState(ev.episodeId);
        const next = applyEvent(current, ev);
        if (next === null) {
          ignored += 1;
          continue;
        }
        cache.set(ev.episodeId, next);
        touched.add(ev.episodeId);
        applied += 1;
      }
      for (const state of cache.values()) this.putState(state);
      for (const episodeId of touched) this.recordChange("state", episodeId, now);
    })();

    return { applied, ignored, touched: [...touched] };
  }

  // -------------------------------------------------------------------------
  // Catalog
  // -------------------------------------------------------------------------

  getEpisode(id: string): CatalogEpisode | null {
    const row = this.db.query<EpisodeRow, [string]>("SELECT * FROM episodes WHERE id = ?").get(id);
    return row ? toEpisode(row) : null;
  }

  allEpisodes(): CatalogEpisode[] {
    return this.db
      .query<EpisodeRow, []>("SELECT * FROM episodes ORDER BY show, season, episode")
      .all()
      .map(toEpisode);
  }

  /** Upsert episodes. Rows whose fields are unchanged emit no change row. */
  registerEpisodes(inputs: CatalogEpisodeInput[], now: number): { upserted: number; unchanged: number } {
    let upserted = 0;
    let unchanged = 0;

    this.db.transaction(() => {
      for (const input of inputs) {
        const availableOnPc = input.availableOnPc ?? true;
        const artwork = JSON.stringify(input.artwork ?? {});
        const existing = this.getEpisode(input.id);
        const same =
          existing !== null &&
          existing.show === input.show &&
          existing.season === input.season &&
          existing.episode === input.episode &&
          existing.title === input.title &&
          existing.sizeBytes === input.sizeBytes &&
          existing.durationMs === (input.durationMs ?? null) &&
          existing.relPath === input.relPath &&
          JSON.stringify(existing.artwork) === artwork &&
          existing.availableOnPc === availableOnPc &&
          existing.removedAt === null;
        if (same) {
          unchanged += 1;
          continue;
        }
        this.db
          .query(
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
          )
          .run(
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
          );
        this.recordChange("catalog", input.id, now);
        upserted += 1;
      }
    })();

    return { upserted, unchanged };
  }

  /**
   * Mark episodes removed from the PC. Progress and watched state are never deleted:
   * re-downloading a season later must restore a library that is already correctly
   * marked watched.
   */
  markRemoved(episodeIds: string[], now: number): { removed: number; unknown: string[] } {
    let removed = 0;
    const unknown: string[] = [];

    this.db.transaction(() => {
      for (const id of episodeIds) {
        const existing = this.getEpisode(id);
        if (!existing) {
          unknown.push(id);
          continue;
        }
        if (existing.removedAt !== null && !existing.availableOnPc) continue;
        this.db
          .query(
            "UPDATE episodes SET available_on_pc = 0, removed_at = ?, updated_at = ? WHERE id = ?",
          )
          .run(now, now, id);
        this.recordChange("removed", id, now);
        removed += 1;
      }
    })();

    return { removed, unknown };
  }
}
