/**
 * The schema, as an ordered list of named migrations.
 *
 * Idempotent by construction: every applied name is recorded in `_migrations` and
 * skipped next time, and each step is also written so that re-running it on a database
 * that already has the objects is harmless. Running the migrator twice, or against a
 * fresh database, or against a database three versions behind, all converge on the same
 * place — which matters more than usual here, because the migrator is run by hand
 * against production from a laptop.
 */

export interface Migration {
  name: string;
  statements: string[];
}

export const MIGRATIONS: Migration[] = [
  {
    // The original VPS schema, so an existing SQLite file migrates in place rather
    // than being rebuilt.
    name: "0001_catalog_state_changes",
    statements: [
      `CREATE TABLE IF NOT EXISTS episodes (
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
       )`,
      `CREATE INDEX IF NOT EXISTS episodes_show_season ON episodes (show, season, episode)`,

      // Playback state, deliberately separate from episodes: deleting media never
      // deletes state, and state may exist for an episode the catalog has not seen.
      `CREATE TABLE IF NOT EXISTS state (
         episode_id  TEXT    PRIMARY KEY,
         position_ms INTEGER NOT NULL,
         duration_ms INTEGER NOT NULL,
         at          INTEGER NOT NULL,
         watched     INTEGER NOT NULL DEFAULT 0,
         watched_at  INTEGER
       )`,

      // The change feed. AUTOINCREMENT is what makes the sync cursor "the last seq you
      // saw" — and SQLite's single writer is what makes that cursor sound. See
      // docs/decisions.md on why this ruled out Postgres.
      `CREATE TABLE IF NOT EXISTS changes (
         seq        INTEGER PRIMARY KEY AUTOINCREMENT,
         kind       TEXT    NOT NULL,
         episode_id TEXT    NOT NULL,
         at         INTEGER NOT NULL
       )`,
      `CREATE INDEX IF NOT EXISTS changes_episode ON changes (episode_id, kind)`,
    ],
  },
  {
    // Per-device credentials: the public endpoint needs one revocable credential per
    // device rather than a shared token in a config file.
    name: "0002_devices",
    statements: [
      `CREATE TABLE IF NOT EXISTS devices (
         id           TEXT    PRIMARY KEY,
         name         TEXT    NOT NULL DEFAULT '',
         role         TEXT    NOT NULL,
         token_hash   TEXT    NOT NULL,
         created_at   INTEGER NOT NULL,
         last_seen_at INTEGER,
         revoked_at   INTEGER
       )`,
      // One-time enrollment codes. Only the hash is stored, exactly like a token.
      `CREATE TABLE IF NOT EXISTS enroll_codes (
         code_hash   TEXT    PRIMARY KEY,
         role        TEXT    NOT NULL,
         name        TEXT    NOT NULL DEFAULT '',
         created_at  INTEGER NOT NULL,
         expires_at  INTEGER NOT NULL,
         redeemed_at INTEGER,
         redeemed_by TEXT
       )`,
      // Fixed-window rate limiting. A serverless function has no memory between
      // invocations, so the counter has to live in the database.
      `CREATE TABLE IF NOT EXISTS rate_limits (
         device_id    TEXT    PRIMARY KEY,
         window_start INTEGER NOT NULL,
         count        INTEGER NOT NULL
       )`,
    ],
  },
  {
    // Artwork bytes, content-addressed, so the library is browsable with the PC off.
    name: "0003_artwork",
    statements: [
      `CREATE TABLE IF NOT EXISTS artwork (
         id           TEXT    PRIMARY KEY,
         bytes        BLOB    NOT NULL,
         byte_length  INTEGER NOT NULL,
         content_type TEXT    NOT NULL,
         created_at   INTEGER NOT NULL
       )`,
    ],
  },
  {
    // Cross-device playback preferences (speed, audio language, subtitles).
    name: "0004_preferences",
    statements: [
      `CREATE TABLE IF NOT EXISTS preferences (
         key        TEXT    PRIMARY KEY,
         value      TEXT    NOT NULL,
         updated_at INTEGER NOT NULL
       )`,
    ],
  },
  {
    // Distinguish episodic series from movies / movie franchises.
    name: "0005_media_type",
    statements: [
      `ALTER TABLE episodes ADD COLUMN media_type TEXT NOT NULL DEFAULT 'series'`,
    ],
  },
];

export const MIGRATIONS_TABLE = `CREATE TABLE IF NOT EXISTS _migrations (
  name       TEXT    PRIMARY KEY,
  applied_at INTEGER NOT NULL
)`;
