/**
 * Artwork rendering: one layout module for poster, thumb and folder image, so the three
 * can never drift apart stylistically.
 *
 * ffmpeg extracted the candidate frames; ImageMagick composes. `caption:` is doing the
 * load-bearing work — it wraps text to a fixed box and shrinks the point size until it
 * fits, which is exactly what "long arc titles like Post-Enies Lobby must wrap or scale
 * to fit" requires. Nothing here re-encodes video.
 */
import { copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { run } from "../ffprobe.ts";

export interface ArtworkLayout {
  width: number;
  height: number;
  /** Text box for the season/arc title, as a fraction of the canvas. */
  titleBox: { width: number; height: number; offsetY: number };
  /** Text box for the show name. */
  showBox: { width: number; height: number; offsetY: number };
  /** How much to darken the frame so text stays readable: 0..100. */
  darken: number;
  /** Height of the bottom-up dark gradient, as a fraction of the canvas. */
  scrimFraction: number;
}

export const POSTER_LAYOUT: ArtworkLayout = {
  width: 1000,
  height: 1500,
  titleBox: { width: 860, height: 420, offsetY: 260 },
  showBox: { width: 860, height: 90, offsetY: 130 },
  darken: 45,
  scrimFraction: 0.72,
};

export const THUMB_LAYOUT: ArtworkLayout = {
  width: 1280,
  height: 720,
  titleBox: { width: 1120, height: 230, offsetY: 140 },
  showBox: { width: 1120, height: 70, offsetY: 55 },
  darken: 40,
  scrimFraction: 0.68,
};

export interface RenderOptions {
  magickPath: string;
  /** TrueType font. ImageMagick has no usable built-in default on NixOS. */
  font: string;
  frame: string;
  seasonTitle: string;
  showName: string;
  out: string;
  layout: ArtworkLayout;
}

/**
 * ImageMagick argument list for one piece of artwork.
 *
 * Exposed separately from the spawn so a test can assert the layout without needing
 * ImageMagick installed.
 */
export function renderArgs(options: RenderOptions): string[] {
  const { layout: l } = options;
  const font = options.font.length > 0 ? ["-font", options.font] : [];
  return [
    options.magickPath,
    options.frame,
    // cover-fit: fill the canvas, crop the overflow, never letterbox
    "-resize", `${l.width}x${l.height}^`,
    "-gravity", "center",
    "-extent", `${l.width}x${l.height}`,
    // darken toward the bottom half so the text has something to sit on
    "-fill", "black",
    "-colorize", `${Math.round(l.darken * 0.35)}%`,
    "(",
      // Tall enough that the title sits in the dark part of the gradient, not on its
      // soft edge — checked by eye against a rendered poster.
      "-size", `${l.width}x${Math.round(l.height * l.scrimFraction)}`,
      "gradient:none-black",
    ")",
    "-gravity", "south",
    "-compose", "over",
    "-composite",
    // season / arc title: wrapped and auto-scaled to the box
    "(",
      "-background", "none",
      "-fill", "white",
      ...font,
      "-gravity", "center",
      "-size", `${l.titleBox.width}x${l.titleBox.height}`,
      `caption:${options.seasonTitle}`,
    ")",
    "-gravity", "south",
    "-geometry", `+0+${l.titleBox.offsetY}`,
    "-composite",
    // show name, smaller, beneath it
    "(",
      "-background", "none",
      "-fill", "#d8d8d8",
      ...font,
      "-gravity", "center",
      "-size", `${l.showBox.width}x${l.showBox.height}`,
      `caption:${options.showName}`,
    ")",
    "-gravity", "south",
    "-geometry", `+0+${l.showBox.offsetY}`,
    "-composite",
    "-strip",
    "-quality", "90",
    options.out,
  ];
}

/**
 * Find a usable TrueType font.
 *
 * ImageMagick on NixOS fails with "unable to read font `(null)'" unless it is told
 * which font to use, so artwork rendering asks fontconfig rather than hoping.
 */
export async function discoverFont(explicit: string): Promise<string> {
  if (explicit.length > 0) return explicit;
  if (process.platform === "win32") {
    for (const candidate of ["C:/Windows/Fonts/segoeuib.ttf", "C:/Windows/Fonts/arialbd.ttf", "C:/Windows/Fonts/arial.ttf"]) {
      if (await Bun.file(candidate).exists()) return candidate;
    }
    return "";
  }
  const result = await run(["fc-match", "-f", "%{file}", "sans-serif:bold"], { timeoutMs: 10_000 });
  if (result.code === 0 && result.stdout.trim().length > 0) return result.stdout.trim();
  const plain = await run(["fc-match", "-f", "%{file}", "sans-serif"], { timeoutMs: 10_000 });
  return plain.code === 0 ? plain.stdout.trim() : "";
}

export interface SeasonArtworkRequest {
  magickPath: string;
  /** Empty means "discover one". */
  fontPath?: string;
  /** Scratch-absolute path to the chosen poster frame. "" to skip the poster. */
  posterFrame: string;
  /** Scratch-absolute path to the chosen thumb frame. "" to skip the thumb. */
  thumbFrame: string;
  seasonTitle: string;
  showName: string;
  /** Season folder in the library. */
  outDir: string;
  /** Set when TMDB already supplied a poster — do not render over it. */
  skipPoster?: boolean;
  /** Set when TMDB already supplied season art for the thumb. */
  skipThumb?: boolean;
}

export interface SeasonArtworkResult {
  /** Absolute paths actually written, for the undo manifest. */
  written: string[];
  warnings: string[];
}

export async function renderSeasonArtwork(req: SeasonArtworkRequest): Promise<SeasonArtworkResult> {
  await mkdir(req.outDir, { recursive: true });
  const written: string[] = [];
  const warnings: string[] = [];
  const font = await discoverFont(req.fontPath ?? "");
  if (font.length === 0) warnings.push("no TrueType font found; artwork text may fail to render");

  const poster = join(req.outDir, "poster.jpg");
  const thumb = join(req.outDir, "thumb.jpg");
  const folder = join(req.outDir, "folder.jpg");

  if (req.skipPoster) {
    // TMDB art wins over a rendered frame: it is the show's own artwork.
  } else if (req.posterFrame.length > 0) {
    const result = await run(
      renderArgs({
        magickPath: req.magickPath,
        font,
        frame: req.posterFrame,
        seasonTitle: req.seasonTitle,
        showName: req.showName,
        out: poster,
        layout: POSTER_LAYOUT,
      }),
      { timeoutMs: 120_000 },
    );
    if (result.code === 0) {
      written.push(poster);
      // folder.jpg is a byte copy of the poster, as Jellyfin and Kodi both expect.
      await copyFile(poster, folder);
      written.push(folder);
    } else {
      warnings.push(`poster render failed: ${result.stderr.trim().slice(0, 200)}`);
    }
  } else {
    warnings.push("no poster frame was available for this season");
  }

  if (req.skipThumb) {
    // already supplied by TMDB
  } else if (req.thumbFrame.length > 0) {
    const result = await run(
      renderArgs({
        magickPath: req.magickPath,
        font,
        frame: req.thumbFrame,
        seasonTitle: req.seasonTitle,
        showName: req.showName,
        out: thumb,
        layout: THUMB_LAYOUT,
      }),
      { timeoutMs: 120_000 },
    );
    if (result.code === 0) written.push(thumb);
    else warnings.push(`thumb render failed: ${result.stderr.trim().slice(0, 200)}`);
  } else {
    warnings.push("no thumb frame was available for this season");
  }

  return { written, warnings };
}
