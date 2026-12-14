import { describe, expect, test } from "bun:test";
import {
  movieFileName,
  movieRelPath,
  movieSubtitleRelPath,
  validateMoviePlan,
  type MovieInventory,
} from "../src/index.js";

const ID_A = "a".repeat(64);
const ID_B = "b".repeat(64);

function makeInventory(overrides: Partial<MovieInventory> = {}): MovieInventory {
  return {
    runId: "20261214-180000",
    downloadsRoot: "/dl",
    movieRoot: "/movies",
    existingRelPaths: [],
    existingFranchises: ["Marvel"],
    files: [
      {
        path: "/dl/Dune.Part.Two.2024.1080p/Dune.Part.Two.1080p.mkv",
        relPath: "Dune.Part.Two.2024.1080p/Dune.Part.Two.1080p.mkv",
        sizeBytes: 5_000_000_000,
        episodeId: ID_A,
        probe: {
          ok: true,
          durationMs: 9_960_000,
          videoCodec: "h264",
          audioLangs: ["eng"],
          subtitleCodecs: [],
          embeddedTitle: null,
        },
        crc: { fromFilename: null, computed: "12345678", match: null },
        duplicateOf: [],
      },
      {
        path: "/dl/Dune.Part.Two.2024.1080p/Sample 1.mkv",
        relPath: "Dune.Part.Two.2024.1080p/Sample 1.mkv",
        sizeBytes: 35_000_000,
        episodeId: ID_B,
        probe: {
          ok: true,
          durationMs: 60_000,
          videoCodec: "h264",
          audioLangs: ["eng"],
          subtitleCodecs: [],
          embeddedTitle: null,
        },
        crc: { fromFilename: null, computed: "87654321", match: null },
        duplicateOf: [],
      },
    ],
    subtitles: [
      {
        path: "/dl/Dune.Part.Two.2024.1080p/Dune Non English.srt",
        relPath: "Dune.Part.Two.2024.1080p/Dune Non English.srt",
        sizeBytes: 12_000,
        ext: ".srt",
      },
    ],
    ...overrides,
  };
}

describe("movie naming helpers", () => {
  test("builds standalone and franchise paths", () => {
    expect(movieFileName("Dune - Part Two", ".mkv", { year: 2024 })).toBe("Dune - Part Two (2024).mkv");
    expect(movieRelPath("Dune - Part Two", ".mkv", { year: 2024 })).toBe("Dune - Part Two (2024).mkv");
    expect(
      movieRelPath("Shang-Chi", ".mkv", { year: 2021, franchise: "Marvel", order: 1 }),
    ).toBe("Marvel/01 - Shang-Chi (2021).mkv");
    expect(movieSubtitleRelPath("Dune - Part Two (2024).mkv", ".srt", "non-english")).toBe(
      "Dune - Part Two (2024).non-english.srt",
    );
    expect(movieSubtitleRelPath("Dune - Part Two (2024).mkv", ".srt")).toBe(
      "Dune - Part Two (2024).srt",
    );
  });
});

describe("validateMoviePlan", () => {
  test("accepts a valid movie plan with sample skip and matching subtitle", () => {
    const inv = makeInventory();
    const res = validateMoviePlan(
      {
        runId: inv.runId,
        movies: [
          {
            sourcePath: inv.files[0]!.path,
            episodeId: ID_A,
            title: "Dune: Part Two",
            filenameTitle: "Dune - Part Two",
            year: 2024,
            franchise: null,
            order: null,
            subtitles: [{ sourcePath: inv.subtitles[0]!.path, tag: "non-english" }],
          },
        ],
        skipped: [
          {
            path: inv.files[1]!.path,
            reason: "sample",
            detail: "1-minute sample clip",
          },
        ],
        warnings: [],
      },
      inv,
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.targets).toHaveLength(1);
    expect(res.targets[0]!.relPath).toBe("Dune - Part Two (2024).mkv");
    expect(res.targets[0]!.subtitles[0]!.relPath).toBe("Dune - Part Two (2024).non-english.srt");
  });

  test("rejects unaccounted files, release clutter, collisions, and franchise mismatches", () => {
    const inv = makeInventory({
      franchise: "Dune",
      existingRelPaths: ["Dune/Dune - Part Two (2024).mkv"],
    });
    const res = validateMoviePlan(
      {
        runId: inv.runId,
        movies: [
          {
            sourcePath: inv.files[0]!.path,
            episodeId: ID_A,
            title: "Dune: Part Two",
            filenameTitle: "Dune.Part.Two.1080p",
            year: 2024,
            franchise: null,
            subtitles: [],
          },
        ],
        skipped: [],
        warnings: [],
      },
      inv,
    );

    expect(res.ok).toBe(false);
    if (res.ok) return;
    const rules = new Set(res.violations.map((v) => v.rule));
    expect(rules.has("filename-clutter")).toBe(true);
    expect(rules.has("franchise-mismatch")).toBe(true);
    expect(rules.has("unaccounted-file")).toBe(true);
  });

  test("rejects filing a probe-failed video", () => {
    const inv = makeInventory();
    inv.files[0]!.probe.ok = false;
    const res = validateMoviePlan(
      {
        runId: inv.runId,
        movies: [
          {
            sourcePath: inv.files[0]!.path,
            episodeId: ID_A,
            title: "Dune: Part Two",
            filenameTitle: "Dune - Part Two",
            year: 2024,
            subtitles: [],
          },
        ],
        skipped: [{ path: inv.files[1]!.path, reason: "sample", detail: "sample" }],
        warnings: [],
      },
      inv,
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.violations.some((v) => v.rule === "probe-failed")).toBe(true);
  });
});
