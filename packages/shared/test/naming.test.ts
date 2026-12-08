import { describe, expect, test } from "bun:test";
import {
  episodeFileName,
  episodeNfoRelPath,
  episodeRelPath,
  extOf,
  isSanitized,
  parseSeasonDirName,
  sanitizeForFilename,
  seasonDirName,
  seasonDirNameForMode,
  seasonDirTitleForMode,
  seasonRelDir,
  seasonSidecarRelPaths,
  stripReleaseClutter,
} from "../src/naming.js";

describe("sanitizeForFilename", () => {
  test.each([
    ["Episode 3: The Fall", "Episode 3 - The Fall"],
    ['He said "no"', "He said 'no'"],
    ["Who? What* Where|", "Who What Where"],
    ["a/b\\c", "abc"],
    ["<angry>", "angry"],
    ["trailing dots...", "trailing dots"],
    ["trailing space   ", "trailing space"],
    ["double  spaces", "double spaces"],
    ["Post-Enies Lobby 01", "Post-Enies Lobby 01"],
  ])("%s -> %s", (input, expected) => {
    expect(sanitizeForFilename(input)).toBe(expected);
  });

  test("strips control characters", () => {
    const bell = String.fromCharCode(7);
    const del = String.fromCharCode(127);
    expect(sanitizeForFilename(`a${bell}b${del}c`)).toBe("abc");
  });

  test("escapes Windows reserved device names", () => {
    expect(sanitizeForFilename("NUL")).toBe("NUL_");
    expect(sanitizeForFilename("com1")).toBe("com1_");
    expect(sanitizeForFilename("CONTACT")).toBe("CONTACT");
  });

  test("is idempotent, which is what isSanitized relies on", () => {
    for (const input of ['A: B "C" <D>', "NUL", "  spaced  ", "Post-Enies Lobby 01"]) {
      const once = sanitizeForFilename(input);
      expect(sanitizeForFilename(once)).toBe(once);
      expect(isSanitized(once)).toBe(true);
    }
    expect(isSanitized("A: B")).toBe(false);
    expect(isSanitized("")).toBe(false);
  });
});

describe("stripReleaseClutter", () => {
  test.each([
    ["[One Pace][496-498] Post-Enies Lobby 01 [1080p][8A2F19C3].mkv", "Post-Enies Lobby 01"],
    ["[SubsPlease] Show - 01 (1080p) [ABCD1234].mkv", "Show - 01"],
    ["Show 01 [Dual-Audio][10bit][x265].mkv", "Show 01"],
  ])("%s -> %s", (input, expected) => {
    expect(stripReleaseClutter(input)).toBe(expected);
  });

  test("strips codec and source tokens that are not bracketed", () => {
    const out = stripReleaseClutter("Some.Show.S02E05.1080p.WEB-DL.H.264-GROUP.mkv");
    expect(out).toContain("Some Show S02E05");
    expect(out).not.toMatch(/1080p|WEB-DL/i);
  });

  test("leaves an already clean name alone", () => {
    expect(stripReleaseClutter("One Pace - S04E01 - Post-Enies Lobby 01.mkv")).toBe(
      "One Pace - S04E01 - Post-Enies Lobby 01",
    );
  });
});

describe("season directories", () => {
  test("both forms parse", () => {
    expect(parseSeasonDirName("Season 04")).toEqual({ season: 4, title: null });
    expect(parseSeasonDirName("Season 19 - Enies Lobby")).toEqual({
      season: 19,
      title: "Enies Lobby",
    });
    // Unpadded is read too: a hand-made library is not always tidy.
    expect(parseSeasonDirName("Season 7")).toEqual({ season: 7, title: null });
    // An arc title may itself contain a dash; the first " - " is the separator.
    expect(parseSeasonDirName("Season 7 - Arlong Park - Part 2")).toEqual({
      season: 7,
      title: "Arlong Park - Part 2",
    });
    expect(parseSeasonDirName("  Season 04  ")).toEqual({ season: 4, title: null });
  });

  test.each([
    "Season",
    "Season X",
    "Specials",
    // No " - " separator: one odd season name, not a titled season.
    "Season 01 Extras",
    // A separator with nothing after it.
    "Season 01 - ",
    // Not a season folder at all.
    "S01",
  ])("refuses %s", (name) => {
    expect(parseSeasonDirName(name)).toBeNull();
  });

  test("the written name is padded, with the title only when given", () => {
    expect(seasonDirName(4)).toBe("Season 04");
    expect(seasonDirName(19, "Enies Lobby")).toBe("Season 19 - Enies Lobby");
    // An empty or whitespace title degrades to the bare form rather than a trailing dash.
    expect(seasonDirName(4, "")).toBe("Season 04");
    expect(seasonDirName(4, "   ")).toBe("Season 04");
  });

  test("the title is sanitized, so the folder is writable on NTFS", () => {
    expect(seasonDirName(12, "Alabasta: Part 2")).toBe("Season 12 - Alabasta - Part 2");
    expect(seasonDirName(12, 'Arc "Two"')).toBe("Season 12 - Arc 'Two'");
    expect(seasonDirName(12, "Arc/Two")).toBe("Season 12 - ArcTwo");
  });

  test("what the written name parses back to", () => {
    // Round-trips: whatever a run writes, a later scan can read.
    for (const [season, title] of [[4, undefined], [19, "Enies Lobby"], [7, "Arlong Park - Part 2"]] as const) {
      const dir = seasonDirName(season, title);
      expect(parseSeasonDirName(dir)).toEqual({ season, title: title ?? null });
    }
  });

  test("local mode carries the arc title, tmdb mode does not", () => {
    expect(seasonDirTitleForMode("local", "Enies Lobby")).toBe("Enies Lobby");
    expect(seasonDirTitleForMode("tmdb", "Season 4")).toBeUndefined();
    expect(seasonDirTitleForMode("local", undefined)).toBeUndefined();

    expect(seasonDirNameForMode("local", 19, "Enies Lobby")).toBe("Season 19 - Enies Lobby");
    expect(seasonDirNameForMode("tmdb", 19, "Enies Lobby")).toBe("Season 19");
  });

  test("the path builders agree with the directory name", () => {
    const arc = "Enies Lobby";
    expect(seasonRelDir("One Pace", 19, arc)).toBe("One Pace/Season 19 - Enies Lobby");
    expect(episodeRelPath("One Pace", 19, 12, "Pirates vs. CP9", ".mkv", arc)).toBe(
      "One Pace/Season 19 - Enies Lobby/One Pace - S19E12 - Pirates vs. CP9.mkv",
    );
    expect(episodeNfoRelPath("One Pace", 19, 12, "Pirates vs. CP9", ".mkv", arc)).toBe(
      "One Pace/Season 19 - Enies Lobby/One Pace - S19E12 - Pirates vs. CP9.nfo",
    );
    expect(seasonSidecarRelPaths("One Pace", 19, arc).every((p) =>
      p.startsWith("One Pace/Season 19 - Enies Lobby/"),
    )).toBe(true);

    // Omitting the title keeps every one of them on the bare form.
    expect(seasonRelDir("Silo (2023)", 3)).toBe("Silo (2023)/Season 03");
    expect(episodeRelPath("Silo (2023)", 3, 1, "The Engineer", ".mkv")).toBe(
      "Silo (2023)/Season 03/Silo (2023) - S03E01 - The Engineer.mkv",
    );
  });
});

describe("target paths", () => {
  test("the documented filename shape", () => {
    expect(episodeFileName("One Piece", 12, 3, "Post-Enies Lobby 03", ".mkv")).toBe(
      "One Piece - S12E03 - Post-Enies Lobby 03.mkv",
    );
    expect(episodeFileName("One Piece", 12, 3, "x", "MKV")).toBe("One Piece - S12E03 - x.mkv");
  });

  test("seasons are zero-padded to two digits", () => {
    expect(seasonDirName(4)).toBe("Season 04");
    expect(seasonDirName(12)).toBe("Season 12");
    expect(seasonDirName(103)).toBe("Season 103");
  });

  test("relative paths are always posix-separated", () => {
    expect(episodeRelPath("One Pace", 4, 1, "Post-Enies Lobby 01", ".mkv")).toBe(
      "One Pace/Season 04/One Pace - S04E01 - Post-Enies Lobby 01.mkv",
    );
  });

  test("the NFO path only swaps the extension", () => {
    expect(episodeNfoRelPath("One Pace", 4, 1, "Post-Enies Lobby 01", ".mkv")).toBe(
      "One Pace/Season 04/One Pace - S04E01 - Post-Enies Lobby 01.nfo",
    );
  });

  test("a title with a colon survives into a legal path", () => {
    const rel = episodeRelPath("Show: Begins", 1, 1, 'Pilot: "Part 1"', ".mp4");
    expect(rel).toBe("Show - Begins/Season 01/Show - Begins - S01E01 - Pilot - 'Part 1'.mp4");
    expect(rel).not.toMatch(/[:"<>|*?]/);
  });

  test("season sidecars are exactly the files a run writes", () => {
    expect(seasonSidecarRelPaths("One Pace", 4)).toEqual([
      "One Pace/Season 04/season.nfo",
      "One Pace/Season 04/poster.jpg",
      "One Pace/Season 04/thumb.jpg",
      "One Pace/Season 04/folder.jpg",
    ]);
  });

  test("extOf is lowercase and tolerates dotless names", () => {
    expect(extOf("a/b/c.MKV")).toBe(".mkv");
    expect(extOf("a/b/c")).toBe("");
    expect(extOf("a.b/c")).toBe("");
  });
});
