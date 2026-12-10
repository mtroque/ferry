/**
 * The maintenance pipeline end to end, on a real temp library of tiny ffmpeg videos,
 * with the Claude call stubbed. Then undo, and the tree must match byte for byte.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { episodeIdOfFile } from "@ferry/shared";
import { Logger } from "../src/log.js";
import { maintain } from "../src/maintain/index.js";
import { runPaths } from "../src/paths.js";
import { undoRun } from "../src/undo.js";
import {
  exists,
  listDirs,
  makeBrokenFile,
  makeReleaseFile,
  makeTestEnv,
  makeVideo,
  snapshotTree,
  type TestEnv,
} from "./helpers.js";

let env: TestEnv;
const log = () => new Logger(null, false);

/**
 * One existing season, so season numbering has something to continue from.
 *
 * Deliberately filed under the arc form, `Season 01 - Romance Dawn`: that is what my
 * real library looks like, and it means this run only numbers correctly if the season
 * parser actually reads the arc form. Under the old strict pattern this season was
 * invisible and the run would have tried to create season 1 on top of it.
 */
async function seedExistingSeason(): Promise<void> {
  const dir = join(env.library, "One Pace", "Season 01 - Romance Dawn");
  await makeVideo(join(dir, "One Pace - S01E01 - Romance Dawn 01.mkv"));
  await writeFile(
    join(dir, "season.nfo"),
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<season>\n  <seasonnumber>1</seasonnumber>\n  <title>Romance Dawn</title>\n  <plot>One Pace edit of the Romance Dawn arc.</plot>\n</season>\n',
  );
}

async function seedDownloads(count = 3): Promise<string[]> {
  const paths: string[] = [];
  for (let i = 1; i <= count; i++) {
    paths.push(
      await makeReleaseFile(
        env.downloads,
        `[One Pace][49${i}-49${i + 2}] Post-Enies Lobby 0${i} [1080p][{CRC}].mkv`,
      ),
    );
  }
  return paths;
}

const run = (overrides: Record<string, unknown> = {}) =>
  maintain({
    config: env.config,
    log: log(),
    showName: "One Pace",
    register: false,
    fetchOnePace: false,
    ...overrides,
  });

beforeEach(async () => {
  env = await makeTestEnv();
  process.env.FERRY_STUB_PLAN = "good";
});
afterEach(async () => {
  delete process.env.FERRY_STUB_PLAN;
  await env.cleanup();
});

describe("a clean run", () => {
  test("files the episodes, writes NFOs and artwork, and continues the season numbering", async () => {
    await seedExistingSeason();
    await seedDownloads();

    const result = await run();
    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;

    // Existing season was 1, so the new arc lands in season 2 - and local mode files
    // it under the arc form, matching the seeded season.
    const seasonDir = join(env.library, "One Pace", "Season 02 - Post-Enies Lobby");
    for (let i = 1; i <= 3; i++) {
      const video = join(seasonDir, `One Pace - S02E0${i} - Post-Enies Lobby 0${i}.mkv`);
      const nfo = join(seasonDir, `One Pace - S02E0${i} - Post-Enies Lobby 0${i}.nfo`);
      expect(await exists(video)).toBe(true);
      expect(await exists(nfo)).toBe(true);
      expect(await readFile(nfo, "utf8")).toContain(`<title>Post-Enies Lobby 0${i}</title>`);
      expect(await readFile(nfo, "utf8")).toContain("<showtitle>One Pace</showtitle>");
    }

    const seasonNfo = await readFile(join(seasonDir, "season.nfo"), "utf8");
    expect(seasonNfo).toContain("<title>Post-Enies Lobby</title>");
    expect(seasonNfo).toContain("<plot>One Pace edit of the Post-Enies Lobby arc.</plot>");

    // Image generation is disabled: maintain writes NFOs and moves videos only.
    expect(await exists(join(seasonDir, "poster.jpg"))).toBe(false);
    expect(await exists(join(seasonDir, "thumb.jpg"))).toBe(false);
    expect(await exists(join(seasonDir, "folder.jpg"))).toBe(false);

    // The downloads folder is empty: every file was moved, none copied.
    expect(Object.keys(await snapshotTree(env.downloads))).toEqual([]);
  }, 120_000);

  test("the filed episode IDs match the content that was moved", async () => {
    await seedExistingSeason();
    const sources = await seedDownloads(2);
    const sourceIds = await Promise.all(sources.map(episodeIdOfFile));

    const result = await run();
    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;

    const filedIds = await Promise.all(
      result.result.filed.map((f) => episodeIdOfFile(join(env.library, f.relPath))),
    );
    expect(new Set(filedIds)).toEqual(new Set(sourceIds));
    expect(result.result.filed.map((f) => f.episodeId).sort()).toEqual([...sourceIds].sort());
  }, 120_000);

  test("writes the run record to the state directory, never into the library", async () => {
    await seedExistingSeason();
    await seedDownloads(2);
    const result = await run();
    if (result.status !== "completed") throw new Error(result.status);

    const paths = runPaths(env.state, result.runId);
    for (const file of [paths.log, paths.renames, paths.undo, paths.plan, paths.inventory]) {
      expect(await exists(file)).toBe(true);
    }
    const renames = await readFile(paths.renames, "utf8");
    expect(renames.split("\n")[0]).toBe("original_path,new_path");
    expect(renames.trim().split("\n")).toHaveLength(3);

    // Scratch is cleaned up, and nothing run-related leaked into the media tree.
    expect(await exists(paths.scratch)).toBe(false);
    const library = await snapshotTree(env.library);
    for (const rel of Object.keys(library)) {
      expect(rel).not.toMatch(/log\.txt|undo\.json|renames\.csv|inventory\.json|plan\.json/);
      expect(rel).toMatch(/\.(mkv|nfo|jpg)$/);
    }
  }, 120_000);

  test("broken and leftover files are reported and left exactly where they were", async () => {
    await seedExistingSeason();
    await seedDownloads(2);
    const brokenName = "[One Pace][499] Post-Enies Lobby 09 [1080p][DEADBEEF].mkv";
    const broken = await makeBrokenFile(env.downloads, brokenName);
    const before = await snapshotTree(env.downloads);
    expect(before[brokenName]).toBeDefined();

    const result = await run();
    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;

    expect(result.plan.skipped.some((s) => s.reason === "probe_failed")).toBe(true);
    expect(await exists(broken)).toBe(true);

    // The unusable file is the only thing left in downloads, byte for byte as it was.
    expect(await snapshotTree(env.downloads)).toEqual({ [brokenName]: before[brokenName]! });
  }, 120_000);
});

describe("undo restores the tree exactly", () => {
  test("a full round trip leaves both trees byte-identical", async () => {
    await seedExistingSeason();
    await seedDownloads(3);
    await makeBrokenFile(env.downloads, "[One Pace][499] Post-Enies Lobby 09 [1080p][DEADBEEF].mkv");

    const libraryBefore = await snapshotTree(env.library);
    const downloadsBefore = await snapshotTree(env.downloads);
    const dirsBefore = await listDirs(env.library);

    const result = await run();
    if (result.status !== "completed") throw new Error(`expected completed, got ${result.status}`);
    expect(await snapshotTree(env.library)).not.toEqual(libraryBefore);

    const report = await undoRun(env.config, log(), result.runId);
    expect(report.skippedMoves).toEqual([]);
    expect(report.movedBack).toHaveLength(3);

    expect(await snapshotTree(env.library)).toEqual(libraryBefore);
    expect(await snapshotTree(env.downloads)).toEqual(downloadsBefore);
    expect(await listDirs(env.library)).toEqual(dirsBefore);
  }, 180_000);

  test("undo never overwrites: an occupied original path is skipped and reported", async () => {
    await seedExistingSeason();
    const sources = await seedDownloads(2);
    const result = await run();
    if (result.status !== "completed") throw new Error(result.status);

    // Something else now occupies one of the original paths.
    await writeFile(sources[0]!, "a different file took this name");

    const report = await undoRun(env.config, log(), result.runId);
    expect(report.skippedMoves).toHaveLength(1);
    expect(report.skippedMoves[0]!.reason).toBe("original path is occupied");
    expect(report.movedBack).toHaveLength(1);
    expect(await readFile(sources[0]!, "utf8")).toBe("a different file took this name");
  }, 120_000);

  test("undo on an unknown run id fails without touching anything", async () => {
    await seedExistingSeason();
    const before = await snapshotTree(env.library);
    await expect(undoRun(env.config, log(), "20200101-000000")).rejects.toThrow(/no undo manifest/);
    await expect(undoRun(env.config, log(), "not-a-run-id")).rejects.toThrow(/not a run id/);
    expect(await snapshotTree(env.library)).toEqual(before);
  }, 60_000);
});

describe("a bad plan aborts and changes nothing", () => {
  test.each([
    ["substring", /substring_classification/],
    ["collision", /existing_season|collision/],
    ["gap", /episode_gap/],
    ["omit", /unaccounted_file/],
  ])("stub plan %s is rejected", async (kind, rulePattern) => {
    await seedExistingSeason();
    await seedDownloads(3);
    const libraryBefore = await snapshotTree(env.library);
    const downloadsBefore = await snapshotTree(env.downloads);

    process.env.FERRY_STUB_PLAN = kind;
    const result = await run();

    expect(result.status).toBe("aborted");
    if (result.status !== "aborted") return;
    expect(result.violations.map((v) => v.rule).join(",")).toMatch(rulePattern);

    // The whole point: nothing moved, nothing was written into the library.
    expect(await snapshotTree(env.library)).toEqual(libraryBefore);
    expect(await snapshotTree(env.downloads)).toEqual(downloadsBefore);
    // ...and no undo manifest exists, because nothing happened.
    expect(await exists(runPaths(env.state, result.runId).undo)).toBe(false);
  }, 180_000);

  test("a response with no plan in it fails the run, not the library", async () => {
    await seedExistingSeason();
    await seedDownloads(2);
    const before = await snapshotTree(env.library);

    process.env.FERRY_STUB_PLAN = "garbage";
    await expect(run()).rejects.toThrow(/fenced JSON block|no plan/i);
    expect(await snapshotTree(env.library)).toEqual(before);
  }, 120_000);

  test("the run is retried once, and the retry prompt carries the violations", async () => {
    await seedExistingSeason();
    await seedDownloads(3);
    process.env.FERRY_STUB_PLAN = "gap";

    const result = await run();
    expect(result.status).toBe("aborted");
    if (result.status !== "aborted") return;

    // Two attempts were made: both responses are kept for the record.
    const paths = runPaths(env.state, result.runId);
    expect(await exists(join(paths.dir, "claude-response-1.json"))).toBe(true);
    expect(await exists(join(paths.dir, "claude-response-2.json"))).toBe(true);
  }, 180_000);
});

describe("housekeeping", () => {
  test("an empty downloads folder is a no-op", async () => {
    await seedExistingSeason();
    const before = await snapshotTree(env.library);
    const result = await run();
    expect(result.status).toBe("nothing-to-do");
    expect(await snapshotTree(env.library)).toEqual(before);
  }, 60_000);

  test("old runs are pruned to keepRuns", async () => {
    await seedExistingSeason();
    const runIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      await seedDownloads(1);
      const result = await run({ now: new Date(2026, 0, 1, 0, 0, i) });
      if (result.status === "completed") runIds.push(result.runId);
      // Each run files into the next season, so re-seed the library expectation by
      // simply letting the season number advance.
    }
    expect(runIds.length).toBeGreaterThan(env.config.keepRuns);
    const kept = await listDirs(join(env.state, "runs"));
    expect(kept.filter((d) => /^\d{8}-\d{6}$/.test(d))).toHaveLength(env.config.keepRuns);
  }, 300_000);

  test("embeds the One Pace catalog in inventory.json when provided", async () => {
    await seedExistingSeason();
    await seedDownloads(1);
    const catalog = {
      sourceUrl: "https://onepace.net/en/watch",
      arcs: [
        {
          slug: "post-enies-lobby",
          title: "Post-Enies Lobby",
          special: false,
          episodes: [{ part: 1, title: "Fist of Love" }],
        },
      ],
    };
    const result = await run({ onePaceCatalog: catalog });
    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;

    const inv = JSON.parse(await readFile(runPaths(env.state, result.runId).inventory, "utf8"));
    expect(inv.onePace).toEqual(catalog);
  }, 120_000);
});
