/**
 * `ferry-agent scan` — walk the library, compute IDs, read the NFOs, register with the
 * server.
 *
 * Scan never renames anything. Renaming only ever happens in `maintain`, against a
 * validated plan; a scan that "fixed" names would be a second, unvalidated path into
 * the library.
 */
import { mkdir } from "node:fs/promises";
import type { CatalogEpisodeInput } from "@ferry/shared";
import type { AgentConfig } from "./config.ts";
import { buildIndex, saveIndex, type LibraryIndex } from "./library.ts";
import type { Logger } from "./log.ts";
import { FerryServerClient } from "./server-client.ts";

export interface ScanResult {
  index: LibraryIndex;
  registered: { upserted: number; unchanged: number } | null;
  skipped: { path: string; reason: string }[];
}

export function toCatalogInput(entry: {
  episodeId: string;
  show: string;
  season: number;
  episode: number;
  title: string;
  sizeBytes: number;
  durationMs: number | null;
  relPath: string;
  artwork: CatalogEpisodeInput["artwork"];
}): CatalogEpisodeInput {
  return {
    id: entry.episodeId,
    show: entry.show,
    season: entry.season,
    episode: entry.episode,
    title: entry.title,
    sizeBytes: entry.sizeBytes,
    durationMs: entry.durationMs,
    relPath: entry.relPath,
    artwork: entry.artwork,
    availableOnPc: true,
  };
}

export async function scan(
  config: AgentConfig,
  log: Logger,
  options: { register?: boolean; probe?: boolean } = {},
): Promise<ScanResult> {
  await mkdir(config.stateDir, { recursive: true });

  log.section("scan");
  for (const root of config.libraryRoots) log.info(`library root: ${root}`);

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
      log.warn(`duplicate content (${episodeId.slice(0, 12)}…) at: ${paths.join(", ")}`);
    }
  }

  await saveIndex(config.stateDir, index);

  let registered: ScanResult["registered"] = null;
  if (options.register ?? true) {
    const client = new FerryServerClient(config.server.url, config.server.token);
    registered = await client.registerEpisodes(index.entries.map(toCatalogInput));
    log.info(`registered with server: ${registered.upserted} upserted, ${registered.unchanged} unchanged`);
  }

  return { index, registered, skipped };
}
