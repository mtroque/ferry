/**
 * Test helpers: a real temp library with real (tiny) video files.
 *
 * The integration tests use actual ffmpeg output rather than fake bytes, because the
 * pipeline's correctness depends on ffprobe succeeding, durations existing, and frame
 * extraction working — none of which a dummy file exercises.
 */
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { parseAgentConfig, type AgentConfig } from "../src/config.js";
import { crc32OfFile } from "../src/crc32.js";
import { run } from "../src/ffprobe.js";

export const FFMPEG = process.env.FERRY_TEST_FFMPEG ?? "ffmpeg";
export const FFPROBE = process.env.FERRY_TEST_FFPROBE ?? "ffprobe";
export const CLAUDE_STUB = join(import.meta.dir, "fixtures", "claude-stub.ts");

export interface TestEnv {
  root: string;
  library: string;
  downloads: string;
  state: string;
  config: AgentConfig;
  cleanup: () => Promise<void>;
}

export async function makeTestEnv(overrides: Record<string, unknown> = {}): Promise<TestEnv> {
  const root = await mkdtemp(join(tmpdir(), "ferry-agent-test-"));
  const library = join(root, "library");
  const downloads = join(root, "downloads");
  const state = join(root, "state");
  await Promise.all([
    mkdir(library, { recursive: true }),
    mkdir(downloads, { recursive: true }),
    mkdir(state, { recursive: true }),
  ]);

  const config = parseAgentConfig(
    {
      libraryRoots: [library],
      downloadsRoot: downloads,
      stateDir: state,
      // A well-formed `<deviceId>.<secret>` pair; the port is deliberately unroutable
      // so a test that forgets to inject a client fails fast instead of hanging.
      server: {
        url: "http://127.0.0.1:1/unused",
        token: `pc-agent.${"T".repeat(43)}`,
      },
      claudePath: CLAUDE_STUB,
      ffmpegPath: FFMPEG,
      ffprobePath: FFPROBE,
      keepRuns: 3,
      ...overrides,
    },
    "test",
  );

  return {
    root,
    library,
    downloads,
    state,
    config,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

/** A real 2-second video, so ffprobe and frame extraction have something to work with. */
export async function makeVideo(path: string, seconds = 2): Promise<void> {
  await mkdir(join(path, "..").toString(), { recursive: true });
  const result = await run([
    FFMPEG,
    "-nostdin",
    "-y",
    "-f", "lavfi",
    "-i", `testsrc=duration=${seconds}:size=128x96:rate=10`,
    "-c:v", "mpeg4",
    "-q:v", "5",
    path,
  ], { timeoutMs: 60_000 });
  if (result.code !== 0) throw new Error(`ffmpeg failed for ${path}: ${result.stderr.slice(-300)}`);
}

/**
 * Create a video whose filename carries its real CRC32, the way a fan release does.
 * Returns the final path.
 */
export async function makeReleaseFile(
  dir: string,
  nameTemplate: string,
  seconds = 2,
): Promise<string> {
  const temp = join(dir, `.staging-${nameTemplate.replace(/[^\w.-]/g, "_")}`);
  await makeVideo(temp, seconds);
  const crc = await crc32OfFile(temp);
  const final = join(dir, nameTemplate.replace("{CRC}", crc));
  await rename(temp, final);
  return final;
}

/** A file that ffprobe cannot read: plausible name, garbage bytes. */
export async function makeBrokenFile(dir: string, name: string): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, Buffer.from("not a video, just some bytes".repeat(10)));
  return path;
}

export interface TreeSnapshot {
  [relPath: string]: string;
}

/** relative path -> sha256 of contents, for every file under `dir`. */
export async function snapshotTree(dir: string): Promise<TreeSnapshot> {
  const out: TreeSnapshot = {};
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) {
        const bytes = await readFile(full);
        out[relative(dir, full).replace(/\\/g, "/")] = createHash("sha256").update(bytes).digest("hex");
      }
    }
  }
  return out;
}

/** Every directory under `dir`, relative and sorted — undo must not leave empties behind. */
export async function listDirs(dir: string): Promise<string[]> {
  const out: string[] = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of await readdir(current, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const full = join(current, entry.name);
      out.push(relative(dir, full).replace(/\\/g, "/"));
      stack.push(full);
    }
  }
  return out.sort();
}

export async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
