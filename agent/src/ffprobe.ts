/**
 * ffprobe and ffmpeg wrappers. Shelling out keeps the agent free of native deps, which
 * is what makes "runs on NixOS and on Windows" a config question rather than a build
 * problem.
 */
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ProbeResult } from "@ferry/shared";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export async function run(
  cmd: string[],
  opts: { cwd?: string; timeoutMs?: number; env?: Record<string, string | undefined> } = {},
): Promise<RunResult> {
  const proc = Bun.spawn(cmd, {
    cwd: opts.cwd,
    // Bun snapshots the environment at startup, so a variable set during this process's
    // lifetime is invisible to a child unless it is passed explicitly.
    env: { ...process.env, ...opts.env },
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const timeout = opts.timeoutMs
    ? setTimeout(() => proc.kill(), opts.timeoutMs)
    : undefined;
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr };
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

export async function probeVideo(ffprobePath: string, file: string): Promise<ProbeResult> {
  const result = await run([
    ffprobePath,
    "-v", "error",
    "-print_format", "json",
    "-show_format",
    "-show_streams",
    file,
  ], { timeoutMs: 60_000 });

  const fail = (error: string): ProbeResult => ({
    ok: false,
    durationMs: null,
    videoCodec: null,
    audioLangs: [],
    subtitleCodecs: [],
    embeddedTitle: null,
    error,
  });

  if (result.code !== 0) return fail(result.stderr.trim().split("\n").slice(-1)[0] ?? `ffprobe exited ${result.code}`);

  let parsed: any;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    return fail("ffprobe produced output that is not JSON");
  }

  const streams: any[] = Array.isArray(parsed.streams) ? parsed.streams : [];
  const video = streams.find((s) => s.codec_type === "video");
  if (!video) return fail("no video stream");

  const durationSeconds = Number(parsed.format?.duration ?? video.duration ?? NaN);
  return {
    ok: true,
    durationMs: Number.isFinite(durationSeconds) ? Math.round(durationSeconds * 1000) : null,
    videoCodec: typeof video.codec_name === "string" ? video.codec_name : null,
    audioLangs: streams
      .filter((s) => s.codec_type === "audio")
      .map((s) => (typeof s.tags?.language === "string" ? s.tags.language : "und")),
    subtitleCodecs: streams
      .filter((s) => s.codec_type === "subtitle")
      .map((s) => (typeof s.codec_name === "string" ? s.codec_name : "unknown")),
    embeddedTitle:
      typeof parsed.format?.tags?.title === "string" && parsed.format.tags.title.trim().length > 0
        ? parsed.format.tags.title.trim()
        : null,
  };
}

/** Fractions of runtime to sample for candidate artwork frames. */
export const FRAME_FRACTIONS = [0.25, 0.4, 0.55, 0.7] as const;

/**
 * Extract candidate frames into the scratch directory. PNG, so composition stays
 * lossless until the final JPEG. Returns the paths that actually got written.
 */
export async function extractFrames(
  ffmpegPath: string,
  file: string,
  durationMs: number | null,
  outDir: string,
): Promise<string[]> {
  if (durationMs === null || durationMs <= 0) return [];
  await mkdir(outDir, { recursive: true });

  const written: string[] = [];
  for (const fraction of FRAME_FRACTIONS) {
    const seconds = (durationMs / 1000) * fraction;
    const out = join(outDir, `p${Math.round(fraction * 100)}.png`);
    const result = await run([
      ffmpegPath,
      "-nostdin",
      "-ss", seconds.toFixed(3),
      "-i", file,
      "-frames:v", "1",
      "-vsync", "0",
      "-y",
      out,
    ], { timeoutMs: 120_000 });
    if (result.code === 0) written.push(out);
  }
  return written;
}

export async function ensureDirFor(file: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
}
