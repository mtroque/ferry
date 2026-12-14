/**
 * End-to-end integration tests for `ferry-agent maintain --movie`, using tiny ffmpeg
 * videos and a stubbed Claude CLI script. Verifies filing, subtitle moves, leftover
 * torrent cleanup, safety preservation when unfiled videos remain, and `undo`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Logger } from "../src/log.js";
import { maintainMovies } from "../src/maintain/movies.js";
import { undoRun } from "../src/undo.js";
import { exists, makeTestEnv, makeVideo, type TestEnv } from "./helpers.js";

let env: TestEnv;
let moviesRoot: string;
let stubPath: string;
const log = () => new Logger(null, false);

async function writeClaudeStub(scriptBody: string): Promise<string> {
  const path = join(env.root, "fake-movie-claude.mjs");
  await writeFile(path, `#!/usr/bin/env bun\n${scriptBody}\n`);
  await chmod(path, 0o755);
  return path;
}

beforeEach(async () => {
  env = await makeTestEnv();
  moviesRoot = join(env.root, "movies");
  await mkdir(moviesRoot, { recursive: true });
  env.config.movieRoots = [moviesRoot];
});

afterEach(async () => {
  await env.cleanup();
});

describe("maintainMovies", () => {
  test("files a torrent folder movie + subtitle, cleans up samples/junk, and undo restores it", async () => {
    const torrentDir = join(env.downloads, "Dune.Part.Two.2024.1080p.HDTS");
    const mainVideo = join(torrentDir, "Dune.Part.Two.1080p.mkv");
    const sampleVideo = join(torrentDir, "Sample 1.mkv");
    const subFile = join(torrentDir, "Dune.Part.Two Non English.srt");
    const junkFile = join(torrentDir, "README.txt");

    await makeVideo(mainVideo);
    await makeVideo(sampleVideo);
    await writeFile(subFile, "1\n00:00:01,000 --> 00:00:02,000\nHello\n");
    await writeFile(junkFile, "downloaded from tracker");

    stubPath = await writeClaudeStub(`
      import { readFileSync } from "node:fs";
      if (process.argv.includes("--help")) {
        console.log("usage --json-schema");
        process.exit(0);
      }
      const inv = JSON.parse(readFileSync("inventory.json", "utf8"));
      const main = inv.files.find((f) => f.relPath.includes("Dune.Part.Two.1080p"));
      const sample = inv.files.find((f) => f.relPath.includes("Sample 1"));
      const sub = inv.subtitles[0];
      console.log(JSON.stringify({
        structured_output: {
          runId: inv.runId,
          movies: [{
            sourcePath: main.path,
            episodeId: main.episodeId,
            title: "Dune: Part Two",
            filenameTitle: "Dune - Part Two",
            year: 2024,
            franchise: null,
            order: null,
            subtitles: [{ sourcePath: sub.path, tag: "non-english" }],
          }],
          skipped: [{ path: sample.path, reason: "sample", detail: "sample clip" }],
          warnings: [],
        },
      }));
    `);
    env.config.claudePath = stubPath;

    const res = await maintainMovies({
      config: env.config,
      log: log(),
      register: false,
    });

    expect(res.status).toBe("completed");
    if (res.status !== "completed") return;

    const filedVideo = join(moviesRoot, "Dune - Part Two (2024).mkv");
    const filedSub = join(moviesRoot, "Dune - Part Two (2024).non-english.srt");
    expect(await exists(filedVideo)).toBe(true);
    expect(await exists(filedSub)).toBe(true);
    expect(await exists(torrentDir)).toBe(false);
    expect(res.result.cleanedDirs).toHaveLength(1);

    // Undo should recreate the torrent dir and move both the movie and subtitle back.
    const undo = await undoRun(env.config, log(), res.runId);
    expect(undo.skippedMoves).toHaveLength(0);
    expect(await exists(filedVideo)).toBe(false);
    expect(await exists(filedSub)).toBe(false);
    expect(await exists(mainVideo)).toBe(true);
    expect(await exists(subFile)).toBe(true);
  });

  test("files a single-file movie into a franchise folder without touching downloadsRoot", async () => {
    const singleFile = join(env.downloads, "Dune.2021.1080p.BluRay.mkv");
    const unrelatedFile = join(env.downloads, "notes.txt");
    await makeVideo(singleFile);
    await writeFile(unrelatedFile, "keep me");

    stubPath = await writeClaudeStub(`
      import { readFileSync } from "node:fs";
      if (process.argv.includes("--help")) {
        console.log("usage --json-schema");
        process.exit(0);
      }
      const inv = JSON.parse(readFileSync("inventory.json", "utf8"));
      const main = inv.files[0];
      console.log(JSON.stringify({
        structured_output: {
          runId: inv.runId,
          movies: [{
            sourcePath: main.path,
            episodeId: main.episodeId,
            title: "Dune",
            filenameTitle: "Dune",
            year: 2021,
            franchise: "Dune",
            order: 1,
            subtitles: [],
          }],
          skipped: [],
          warnings: [],
        },
      }));
    `);
    env.config.claudePath = stubPath;

    const res = await maintainMovies({
      config: env.config,
      log: log(),
      franchise: "Dune",
      register: false,
    });

    expect(res.status).toBe("completed");
    if (res.status !== "completed") return;
    expect(await exists(join(moviesRoot, "Dune", "01 - Dune (2021).mkv"))).toBe(true);
    expect(await exists(singleFile)).toBe(false);
    expect(await exists(unrelatedFile)).toBe(true);
    expect(res.result.cleanedDirs).toHaveLength(0);
  });

  test("preserves torrent folder if an out_of_scope video remains inside it", async () => {
    const mixedDir = join(env.downloads, "MixedPack");
    const movie = join(mixedDir, "Arrival.2016.1080p.mkv");
    const episode = join(mixedDir, "Silo.S01E01.1080p.mkv");
    await makeVideo(movie);
    await makeVideo(episode);

    stubPath = await writeClaudeStub(`
      import { readFileSync } from "node:fs";
      if (process.argv.includes("--help")) {
        console.log("usage --json-schema");
        process.exit(0);
      }
      const inv = JSON.parse(readFileSync("inventory.json", "utf8"));
      const m = inv.files.find((f) => f.relPath.includes("Arrival"));
      const ep = inv.files.find((f) => f.relPath.includes("Silo"));
      console.log(JSON.stringify({
        structured_output: {
          runId: inv.runId,
          movies: [{
            sourcePath: m.path,
            episodeId: m.episodeId,
            title: "Arrival",
            filenameTitle: "Arrival",
            year: 2016,
            subtitles: [],
          }],
          skipped: [{ path: ep.path, reason: "out_of_scope", detail: "TV episode" }],
          warnings: [],
        },
      }));
    `);
    env.config.claudePath = stubPath;

    const res = await maintainMovies({
      config: env.config,
      log: log(),
      register: false,
    });

    expect(res.status).toBe("completed");
    if (res.status !== "completed") return;
    expect(await exists(join(moviesRoot, "Arrival (2016).mkv"))).toBe(true);
    expect(await exists(episode)).toBe(true);
    expect(res.result.cleanedDirs).toHaveLength(0);
  });
});
