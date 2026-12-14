/**
 * `ferry-agent scan` - walk the library, compute IDs, read the NFOs, push catalog and
 * artwork to the server.
 *
 * Scan never renames anything. Renaming only ever happens in `maintain`, against a
 * validated plan; a scan that "fixed" names would be a second, unvalidated path into
 * the library.
 *
 * What changed with the move to a hosted server: artwork now goes *up*. The catalog row
 * no longer points at a file on the PC, it points at a content hash the server holds,
 * so both devices can draw the full library with the PC switched off.
 */
import { mkdir } from "node:fs/promises";
import type { ArtworkRefs, CatalogEpisodeInput } from "@ferry/shared";
import { artworkKey, syncArtwork, type ArtworkSyncResult } from "./artwork-sync.js";
import type { AgentConfig } from "./config.js";
import { buildIndex, saveIndex, type LibraryEntry, type LibraryIndex } from "./library.js";
import type { Logger } from "./log.js";
import { FerryServerClient } from "./server-client.js";

export interface ScanResult {
  index: LibraryIndex;
  registered: { upserted: number; unchanged: number } | null;
  artwork: ArtworkSyncResult | null;
  skipped: { path: string; reason: string }[];
}

/**
 * A library entry becomes a catalog row.
 *
 * `artwork` comes from the artwork sync rather than from the entry, because the entry
 * holds library-relative paths and the catalog holds content hashes.
 */
export function toCatalogInput(entry: LibraryEntry, artwork: ArtworkRefs = {}): CatalogEpisodeInput {
  return {
    id: entry.episodeId,
    show: entry.show,
    mediaType: entry.mediaType ?? "series",
    season: entry.season,
    episode: entry.episode,
    title: entry.title,
    sizeBytes: entry.sizeBytes,
    durationMs: entry.durationMs,
    relPath: entry.relPath,
    artwork,
    availableOnPc: true,
  };
}

export function clientFor(config: AgentConfig): FerryServerClient {
  return new FerryServerClient({
    baseUrl: config.server.url,
    token: config.server.token,
    protectionBypass: config.server.protectionBypass,
    deviceId: config.deviceId,
  });
}

export async function scan(
  config: AgentConfig,
  log: Logger,
  options: { register?: boolean; probe?: boolean; client?: FerryServerClient } = {},
): Promise<ScanResult> {
  await mkdir(config.stateDir, { recursive: true });

  log.section("scan");
  for (const root of config.libraryRoots) log.info(`library root: ${root}`);
  for (const root of config.movieRoots ?? []) log.info(`movie root: ${root}`);

  const { index, skipped } = await buildIndex(config, {
    probe: options.probe ?? true,
    onFile: (path, i, total) => {
      if (i % 25 === 0) log.info(`[${i + 1}/${total}] ${path}`);
    },
  });

  log.info(`indexed ${index.entries.length} episodes`);
  for (const s of skipped) log.warn(`skipped ${s.path}: ${s.reason}`);

  const duplicates = new Map<string, string[]>();
  for (const entry of index.entries) {
    const list = duplicates.get(entry.episodeId) ?? [];
    list.push(entry.relPath);
    duplicates.set(entry.episodeId, list);
  }
  for (const [episodeId, paths] of duplicates) {
    if (paths.length > 1) {
      log.warn(`duplicate content (${episodeId.slice(0, 12)}) at: ${paths.join(", ")}`);
    }
  }

  await saveIndex(config.stateDir, index);

  const register = options.register ?? true;
  const client = register ? (options.client ?? clientFor(config)) : null;

  // Artwork first: the catalog rows reference the hashes, so uploading after
  // registering would leave the devices briefly pointing at blobs that do not exist.
  const artwork = await syncArtwork(config, log, index.entries, client);

  let registered: ScanResult["registered"] = null;
  if (client) {
    registered = await client.registerEpisodes(
      index.entries.map((entry) => toCatalogInput(entry, artwork.refs.get(artworkKey(entry)) ?? {})),
    );
    log.info(
      `registered with server: ${registered.upserted} upserted, ${registered.unchanged} unchanged`,
    );
  }

  return { index, registered, artwork, skipped };
}
