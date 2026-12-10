/**
 * The inventory is everything the agent measured before calling Claude. It is written
 * to the run's scratch directory as `inventory.json` and is the only data file Claude
 * is allowed to read, alongside the candidate frames.
 */

export type MaintenanceMode = "local" | "tmdb";

export interface ProbeResult {
  ok: boolean;
  durationMs: number | null;
  videoCodec: string | null;
  audioLangs: string[];
  subtitleCodecs: string[];
  embeddedTitle: string | null;
  error?: string;
}

export interface CrcResult {
  /** CRC32 parsed from the filename, uppercase hex, or null if the name has none. */
  fromFilename: string | null;
  /** CRC32 computed over the file bytes, uppercase hex. */
  computed: string | null;
  /** null when the filename carries no CRC to compare against. */
  match: boolean | null;
}

export interface InventoryFile {
  /** Absolute path, `/`-separated even on Windows. */
  path: string;
  /** Path relative to `downloadsRoot`. What the prompt shows Claude. */
  relPath: string;
  sizeBytes: number;
  episodeId: string;
  probe: ProbeResult;
  crc: CrcResult;
  /** Candidate frames for artwork, relative to the scratch directory. */
  frames: string[];
  /** Other inventory paths with the same episode ID. */
  duplicateOf: string[];
}

export interface InventoryShow {
  name: string;
  source: MaintenanceMode;
  tmdbId?: number;
  /** Season numbers that already exist in the library for this show. */
  existingSeasons: number[];
}

export interface Inventory {
  runId: string;
  mode: MaintenanceMode;
  show: InventoryShow;
  /** Free-text per-run rules, passed through to Claude verbatim. */
  rules?: string;
  /**
   * Full arc/show names the agent already knows about — from existing library folders
   * and season NFOs. The validator uses these to reject substring classification
   * ("Enies Lobby" when the file says "Post-Enies Lobby").
   */
  knownNames: string[];
  downloadsRoot: string;
  libraryRoot: string;
  /** Existing library-relative paths, so the validator can reject collisions. */
  existingRelPaths: string[];
  files: InventoryFile[];
  /** TMDB search + season/episode context, `tmdb` mode only. Opaque to the validator. */
  tmdb?: unknown;
  /** One Pace arc/episode titles from onepace.net, when available in `local` mode. Opaque to the validator. */
  onePace?: unknown;
}

export function inventoryFileByPath(inv: Inventory, path: string): InventoryFile | undefined {
  const needle = path.replace(/\\/g, "/");
  return inv.files.find((f) => f.path === needle || f.relPath === needle);
}
