/**
 * Jellyfin/Kodi-style NFOs.
 *
 * Only fields with a verified source are written. A plot, rating or cast list that
 * nobody fetched is not "missing metadata", it is a fabrication, so there is no code
 * path here that can produce one.
 */
import { encodeXml } from "../library.ts";

export interface SeasonNfoFields {
  season: number;
  title: string;
  description: string;
}

export function seasonNfo(fields: SeasonNfoFields): string {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    "<season>",
    `  <seasonnumber>${fields.season}</seasonnumber>`,
    `  <title>${encodeXml(fields.title)}</title>`,
    `  <plot>${encodeXml(fields.description)}</plot>`,
    "</season>",
    "",
  ].join("\n");
}

export interface EpisodeNfoFields {
  title: string;
  showTitle: string;
  season: number;
  episode: number;
  /** tmdb mode only, straight from TMDB. */
  overview?: string;
  /** tmdb mode only, straight from TMDB. */
  airedDate?: string;
  /** tmdb mode only. */
  tmdbEpisodeId?: number;
}

export function episodeNfo(fields: EpisodeNfoFields): string {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    "<episodedetails>",
    `  <title>${encodeXml(fields.title)}</title>`,
    `  <showtitle>${encodeXml(fields.showTitle)}</showtitle>`,
    `  <season>${fields.season}</season>`,
    `  <episode>${fields.episode}</episode>`,
  ];
  if (fields.overview !== undefined && fields.overview.length > 0) {
    lines.push(`  <plot>${encodeXml(fields.overview)}</plot>`);
  }
  if (fields.airedDate !== undefined && fields.airedDate.length > 0) {
    lines.push(`  <aired>${encodeXml(fields.airedDate)}</aired>`);
  }
  if (fields.tmdbEpisodeId !== undefined) {
    lines.push(`  <uniqueid type="tmdb">${fields.tmdbEpisodeId}</uniqueid>`);
  }
  lines.push("</episodedetails>", "");
  return lines.join("\n");
}
