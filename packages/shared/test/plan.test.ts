import { describe, expect, test } from "bun:test";
import {
  longestKnownNameIn,
  isSubstringClassification,
  isInsideRoot,
  parsePlan,
  validatePlan,
  type Plan,
} from "../src/plan.js";
import type { Inventory, InventoryFile } from "../src/inventory.js";

const LIB = "/srv/media";
const DL = "/srv/downloads/onepace";
const id = (n: number) => String(n).padStart(2, "0").repeat(32);

function file(overrides: Partial<InventoryFile> & { relPath: string }): InventoryFile {
  const relPath = overrides.relPath;
  return {
    path: `${DL}/${relPath}`,
    sizeBytes: 1_374_389_534,
    episodeId: id(1),
    probe: {
      ok: true,
      durationMs: 1_420_000,
      videoCodec: "h264",
      audioLangs: ["ja"],
      subtitleCodecs: ["ass"],
      embeddedTitle: null,
    },
    crc: { fromFilename: "8A2F19C3", computed: "8A2F19C3", match: true },
    frames: [`frames/${overrides.episodeId ?? id(1)}/p25.png`, `frames/${overrides.episodeId ?? id(1)}/p40.png`],
    duplicateOf: [],
    ...overrides,
  };
}

/**
 * Three Post-Enies Lobby files. `knownNames` deliberately contains both arc names, so
 * every test runs against the ambiguity the substring rule exists for.
 */
function inventory(overrides: Partial<Inventory> = {}): Inventory {
  const files = [1, 2, 3].map((n) =>
    file({
      relPath: `[One Pace][496-49${n}] Post-Enies Lobby 0${n} [1080p][8A2F19C3].mkv`,
      episodeId: id(n),
      frames: [`frames/${id(n)}/p25.png`, `frames/${id(n)}/p40.png`],
    }),
  );
  return {
    runId: "20261208-013200",
    mode: "local",
    show: { name: "One Pace", source: "local", existingSeasons: [1, 2, 3] },
    knownNames: ["One Pace", "Enies Lobby", "Post-Enies Lobby", "Water 7"],
    downloadsRoot: DL,
    libraryRoot: LIB,
    existingRelPaths: ["One Pace/Season 03/One Pace - S03E01 - Water 7 01.mkv"],
    files,
    ...overrides,
  };
}

function plan(overrides: Partial<Plan> = {}, inv = inventory()): Plan {
  return {
    runId: inv.runId,
    show: "One Pace",
    mode: "local",
    episodes: inv.files.map((f, i) => ({
      sourcePath: f.path,
      episodeId: f.episodeId,
      season: 4,
      episode: i + 1,
      title: `Post-Enies Lobby 0${i + 1}`,
      filenameTitle: `Post-Enies Lobby 0${i + 1}`,
    })),
    skipped: [],
    seasons: [
      {
        season: 4,
        seasonTitle: "Post-Enies Lobby",
        seasonDescription: "One Pace edit of the Post-Enies Lobby arc.",
        posterFrame: `frames/${id(1)}/p25.png`,
        thumbFrame: `frames/${id(2)}/p40.png`,
      },
    ],
    warnings: [],
    ...overrides,
  };
}

const rulesOf = (result: ReturnType<typeof validatePlan>) =>
  result.ok ? [] : [...new Set(result.violations.map((x) => x.rule))].sort();

describe("the happy path", () => {
  test("a correct plan validates and produces the expected targets", () => {
    const result = validatePlan(plan(), inventory());
    if (!result.ok) throw new Error(JSON.stringify(result.violations, null, 2));
    // Local mode: the season folder carries the arc name, matching the convention the
    // existing One Pace library already uses.
    expect(result.targets.map((t) => t.relPath)).toEqual([
      "One Pace/Season 04 - Post-Enies Lobby/One Pace - S04E01 - Post-Enies Lobby 01.mkv",
      "One Pace/Season 04 - Post-Enies Lobby/One Pace - S04E02 - Post-Enies Lobby 02.mkv",
      "One Pace/Season 04 - Post-Enies Lobby/One Pace - S04E03 - Post-Enies Lobby 03.mkv",
    ]);
    expect(result.targets[0]!.nfoRelPath).toBe(
      "One Pace/Season 04 - Post-Enies Lobby/One Pace - S04E01 - Post-Enies Lobby 01.nfo",
    );
    expect(result.seasonDirs).toEqual(["One Pace/Season 04 - Post-Enies Lobby"]);
  });

  test("relative inventory paths are accepted as source paths", () => {
    const inv = inventory();
    const p = plan({}, inv);
    p.episodes = p.episodes.map((e, i) => ({ ...e, sourcePath: inv.files[i]!.relPath }));
    expect(validatePlan(p, inv).ok).toBe(true);
  });
});

describe('substring classification: "Post-Enies Lobby" is not "Enies Lobby"', () => {
  test("claiming the shorter arc name for Post-Enies Lobby files aborts the run", () => {
    const inv = inventory();
    const p = plan(
      {
        seasons: [
          {
            season: 4,
            seasonTitle: "Enies Lobby",
            seasonDescription: "One Pace edit of the Enies Lobby arc.",
            posterFrame: `frames/${id(1)}/p25.png`,
            thumbFrame: `frames/${id(2)}/p40.png`,
          },
        ],
      },
      inv,
    );
    const result = validatePlan(p, inv);
    expect(result.ok).toBe(false);
    expect(rulesOf(result)).toContain("substring_classification");
    if (!result.ok) {
      const violation = result.violations.find((x) => x.rule === "substring_classification");
      expect(violation!.detail).toContain("Post-Enies Lobby");
    }
  });

  test("the full arc name is accepted for the same files", () => {
    expect(validatePlan(plan(), inventory()).ok).toBe(true);
  });

  test("genuine Enies Lobby files may be titled Enies Lobby", () => {
    const files = [1, 2].map((n) =>
      file({
        relPath: `[One Pace][30${n}] Enies Lobby 0${n} [1080p][8A2F19C3].mkv`,
        episodeId: id(n),
        frames: [`frames/${id(n)}/p25.png`],
      }),
    );
    const inv = inventory({ files });
    const p = plan({}, inv);
    p.episodes = files.map((f, i) => ({
      sourcePath: f.path,
      episodeId: f.episodeId,
      season: 4,
      episode: i + 1,
      title: `Enies Lobby 0${i + 1}`,
      filenameTitle: `Enies Lobby 0${i + 1}`,
    }));
    p.seasons = [
      {
        season: 4,
        seasonTitle: "Enies Lobby",
        seasonDescription: "One Pace edit of the Enies Lobby arc.",
        posterFrame: `frames/${id(1)}/p25.png`,
        thumbFrame: `frames/${id(1)}/p25.png`,
      },
    ];
    const result = validatePlan(p, inv);
    if (!result.ok) throw new Error(JSON.stringify(result.violations, null, 2));
  });

  test("longestKnownNameIn prefers the longest match", () => {
    const names = ["Enies Lobby", "Post-Enies Lobby"];
    expect(longestKnownNameIn("Post-Enies Lobby 01.mkv", names)).toBe("Post-Enies Lobby");
    expect(longestKnownNameIn("Enies Lobby 01.mkv", names)).toBe("Enies Lobby");
    expect(longestKnownNameIn("Water 7 01.mkv", names)).toBeUndefined();
  });

  test("matching ignores separators and case, so dots and dashes cannot sneak past", () => {
    const names = ["Post-Enies Lobby"];
    expect(isSubstringClassification("post.enies.lobby.01.mkv", "Enies Lobby", names)).toBe(true);
    expect(isSubstringClassification("POST_ENIES_LOBBY_01.mkv", "Enies Lobby", names)).toBe(true);
    expect(isSubstringClassification("Post-Enies Lobby 01.mkv", "Post-Enies Lobby", names)).toBe(false);
  });
});

describe("collisions never overwrite", () => {
  test("a target that already exists in the library aborts", () => {
    const inv = inventory({
      existingRelPaths: [
        "One Pace/Season 04 - Post-Enies Lobby/One Pace - S04E02 - Post-Enies Lobby 02.mkv",
      ],
      show: { name: "One Pace", source: "local", existingSeasons: [1, 2, 3] },
    });
    expect(rulesOf(validatePlan(plan({}, inv), inv))).toContain("collision");
  });

  test("an existing season.nfo or artwork file aborts just as hard as a video", () => {
    for (const rel of [
      "One Pace/Season 04 - Post-Enies Lobby/season.nfo",
      "One Pace/Season 04 - Post-Enies Lobby/poster.jpg",
      "One Pace/Season 04 - Post-Enies Lobby/thumb.jpg",
      "One Pace/Season 04 - Post-Enies Lobby/folder.jpg",
      "One Pace/Season 04 - Post-Enies Lobby/One Pace - S04E01 - Post-Enies Lobby 01.nfo",
    ]) {
      const inv = inventory({ existingRelPaths: [rel] });
      expect(rulesOf(validatePlan(plan({}, inv), inv))).toContain("collision");
    }
  });

  test("two plan entries targeting one path abort", () => {
    const inv = inventory();
    const p = plan({}, inv);
    p.episodes[1] = { ...p.episodes[1]!, episode: 1, title: "Post-Enies Lobby 01", filenameTitle: "Post-Enies Lobby 01" };
    expect(rulesOf(validatePlan(p, inv))).toEqual(
      expect.arrayContaining(["collision", "episode_duplicate"]),
    );
  });
});

describe("season boundaries", () => {
  test("filing into an existing season aborts", () => {
    const inv = inventory();
    const p = plan({}, inv);
    p.episodes = p.episodes.map((e) => ({ ...e, season: 3 }));
    p.seasons = [{ ...p.seasons[0]!, season: 3 }];
    expect(rulesOf(validatePlan(p, inv))).toContain("existing_season");
  });

  test("local mode must continue from the highest existing season", () => {
    const inv = inventory();
    const p = plan({}, inv);
    p.episodes = p.episodes.map((e) => ({ ...e, season: 9 }));
    p.seasons = [{ ...p.seasons[0]!, season: 9 }];
    expect(rulesOf(validatePlan(p, inv))).toContain("season_not_continuing");
  });

  test("a source outside the downloads root aborts", () => {
    const inv = inventory();
    const p = plan({}, inv);
    const f = inv.files[0]!;
    f.path = `${LIB}/One Pace/Season 03/One Pace - S03E01 - Water 7 01.mkv`;
    p.episodes[0] = { ...p.episodes[0]!, sourcePath: f.path };
    expect(rulesOf(validatePlan(p, inv))).toContain("path_escape");
  });

  test("isInsideRoot is a real prefix check, not a string startsWith", () => {
    expect(isInsideRoot("/srv/media/One Pace/x.mkv", "/srv/media")).toBe(true);
    expect(isInsideRoot("/srv/media", "/srv/media")).toBe(true);
    expect(isInsideRoot("/srv/media-other/x.mkv", "/srv/media")).toBe(false);
    expect(isInsideRoot("/srv/mediax", "/srv/media")).toBe(false);
    expect(isInsideRoot("C:/media/x.mkv".replace(/\//g, "\\"), "C:/media")).toBe(true);
  });
});

describe("season folder naming", () => {
  test("tmdb mode files into bare numbered folders", () => {
    const inv = inventory({
      mode: "tmdb",
      show: { name: "One Pace", source: "tmdb", existingSeasons: [1, 2, 3] },
    });
    const p = plan({ mode: "tmdb" }, inv);
    const result = validatePlan(p, inv);
    if (!result.ok) throw new Error(JSON.stringify(result.violations, null, 2));

    // The plan still names the season; tmdb mode simply does not put it in the path.
    expect(p.seasons[0]!.seasonTitle).toBe("Post-Enies Lobby");
    expect(result.seasonDirs).toEqual(["One Pace/Season 04"]);
    expect(result.targets[0]!.relPath).toBe(
      "One Pace/Season 04/One Pace - S04E01 - Post-Enies Lobby 01.mkv",
    );
  });

  test("episodes, NFOs and season sidecars all land in the same folder", () => {
    for (const mode of ["local", "tmdb"] as const) {
      const inv = inventory({
        mode,
        show: { name: "One Pace", source: mode, existingSeasons: [1, 2, 3] },
      });
      const result = validatePlan(plan({ mode }, inv), inv);
      if (!result.ok) throw new Error(JSON.stringify(result.violations, null, 2));

      const dir = result.seasonDirs[0]!;
      // If these diverged, the collision check would be guarding paths the executor
      // never writes - which is the entire reason the path builders are shared.
      for (const t of result.targets) {
        expect(t.relPath.startsWith(`${dir}/`)).toBe(true);
        expect(t.nfoRelPath.startsWith(`${dir}/`)).toBe(true);
      }
    }
  });

  test("a sanitised arc name is used consistently in every path", () => {
    const inv = inventory();
    const p = plan({}, inv);
    p.seasons = [{ ...p.seasons[0]!, seasonTitle: "Alabasta: Part 2", seasonDescription: "One Pace edit of the Alabasta: Part 2 arc." }];
    const result = validatePlan(p, inv);
    if (!result.ok) throw new Error(JSON.stringify(result.violations, null, 2));
    expect(result.seasonDirs).toEqual(["One Pace/Season 04 - Alabasta - Part 2"]);
    expect(result.targets[0]!.relPath.startsWith("One Pace/Season 04 - Alabasta - Part 2/")).toBe(true);
  });
});

describe("collisions and existing seasons work under both naming forms", () => {
  test("an existing arc-named episode file is a collision", () => {
    const inv = inventory({
      // The run would file S04E01 into the arc folder; that exact file already exists.
      existingRelPaths: [
        "One Pace/Season 04 - Post-Enies Lobby/One Pace - S04E01 - Post-Enies Lobby 01.mkv",
      ],
    });
    expect(rulesOf(validatePlan(plan({}, inv), inv))).toContain("collision");
  });

  test("an existing arc-named season NFO is a collision", () => {
    const inv = inventory({
      existingRelPaths: ["One Pace/Season 04 - Post-Enies Lobby/season.nfo"],
    });
    expect(rulesOf(validatePlan(plan({}, inv), inv))).toContain("collision");
  });

  test("an existing arc-named poster is a collision", () => {
    const inv = inventory({
      existingRelPaths: ["One Pace/Season 04 - Post-Enies Lobby/poster.jpg"],
    });
    expect(rulesOf(validatePlan(plan({}, inv), inv))).toContain("collision");
  });

  test("the bare-form path is not a collision for a local run, and vice versa", () => {
    // A local run writes the arc form, so a stale bare-form file does not collide with
    // it. This is the honest consequence of the two forms coexisting, and it is why
    // existingSeasons - which is number-based - is the real guard against refiling.
    const bare = inventory({
      existingRelPaths: ["One Pace/Season 04/One Pace - S04E01 - Post-Enies Lobby 01.mkv"],
    });
    expect(rulesOf(validatePlan(plan({}, bare), bare))).not.toContain("collision");

    const arc = inventory({
      mode: "tmdb",
      show: { name: "One Pace", source: "tmdb", existingSeasons: [1, 2, 3] },
      existingRelPaths: [
        "One Pace/Season 04 - Post-Enies Lobby/One Pace - S04E01 - Post-Enies Lobby 01.mkv",
      ],
    });
    expect(rulesOf(validatePlan(plan({ mode: "tmdb" }, arc), arc))).not.toContain("collision");
  });

  test("filing into a season that already exists aborts, whatever its folder is called", () => {
    // `existingSeasons` is a list of numbers, discovered by parsing folder names, so it
    // protects an arc-named season exactly as it protects a bare one. The agent-side
    // test for that parsing is in agent/test/agent.unit.test.ts.
    for (const mode of ["local", "tmdb"] as const) {
      const inv = inventory({
        mode,
        show: { name: "One Pace", source: mode, existingSeasons: [1, 2, 3, 4] },
      });
      expect(rulesOf(validatePlan(plan({ mode }, inv), inv))).toContain("existing_season");
    }
  });
});

describe("gaps and duplicate episode numbers abort", () => {
  test("a gap aborts", () => {
    const inv = inventory();
    const p = plan({}, inv);
    p.episodes[2] = { ...p.episodes[2]!, episode: 5, title: "Post-Enies Lobby 05", filenameTitle: "Post-Enies Lobby 05" };
    const result = validatePlan(p, inv);
    expect(rulesOf(result)).toContain("episode_gap");
    if (!result.ok) {
      expect(result.violations.find((x) => x.rule === "episode_gap")!.detail).toContain("3, 4");
    }
  });

  test("a duplicate episode number aborts", () => {
    const inv = inventory();
    const p = plan({}, inv);
    p.episodes[2] = { ...p.episodes[2]!, episode: 2 };
    expect(rulesOf(validatePlan(p, inv))).toContain("episode_duplicate");
  });

  test("a season that does not start at 1 is fine as long as it is contiguous", () => {
    const inv = inventory();
    const p = plan({}, inv);
    p.episodes = p.episodes.map((e, i) => ({
      ...e,
      episode: 11 + i,
      title: `Post-Enies Lobby ${11 + i}`,
      filenameTitle: `Post-Enies Lobby ${11 + i}`,
    }));
    expect(validatePlan(p, inv).ok).toBe(true);
  });
});

describe("broken and ambiguous files are never acted on", () => {
  test("a chosen source that failed ffprobe aborts the run", () => {
    const inv = inventory();
    inv.files[1]!.probe = { ...inv.files[1]!.probe, ok: false, error: "moov atom not found" };
    expect(rulesOf(validatePlan(plan({}, inv), inv))).toContain("source_unusable");
  });

  test("a chosen source that failed its CRC check aborts the run", () => {
    const inv = inventory();
    inv.files[1]!.crc = { fromFilename: "8A2F19C3", computed: "DEADBEEF", match: false };
    expect(rulesOf(validatePlan(plan({}, inv), inv))).toContain("source_unusable");
  });

  test("a broken file must be reported in skipped, with the measured reason", () => {
    const inv = inventory();
    const broken = inv.files[2]!;
    broken.probe = { ...broken.probe, ok: false, error: "moov atom not found" };
    const p = plan({}, inv);
    p.episodes = p.episodes.slice(0, 2);

    // omitted entirely
    expect(rulesOf(validatePlan({ ...p, skipped: [] }, inv))).toEqual(
      expect.arrayContaining(["broken_file_not_reported", "unaccounted_file"]),
    );
    // reported, but with the wrong reason
    expect(
      rulesOf(validatePlan({ ...p, skipped: [{ path: broken.path, reason: "unknown", detail: "?" }] }, inv)),
    ).toContain("broken_file_not_reported");
    // reported correctly
    const okResult = validatePlan(
      { ...p, skipped: [{ path: broken.path, reason: "probe_failed", detail: "moov atom not found" }] },
      inv,
    );
    if (!okResult.ok) throw new Error(JSON.stringify(okResult.violations, null, 2));
  });

  test("a file nobody decided about aborts the run", () => {
    const inv = inventory();
    const p = plan({}, inv);
    p.episodes = p.episodes.slice(0, 2);
    const result = validatePlan(p, inv);
    expect(rulesOf(result)).toContain("unaccounted_file");
    if (!result.ok) {
      expect(result.violations.find((x) => x.rule === "unaccounted_file")!.path).toContain("Post-Enies Lobby 03");
    }
  });

  test("a file cannot be both planned and skipped", () => {
    const inv = inventory();
    const p = plan({}, inv);
    p.skipped = [{ path: inv.files[0]!.path, reason: "unknown", detail: "?" }];
    expect(rulesOf(validatePlan(p, inv))).toContain("double_accounted_file");
  });

  test("an unselected duplicate must report its size and the copy that won", () => {
    const inv = inventory();
    const loose = file({
      relPath: "Post-Enies Lobby 03 (loose).mkv",
      episodeId: id(9),
      sizeBytes: 900_000_000,
      frames: [],
    });
    loose.duplicateOf = [inv.files[2]!.path];
    inv.files.push(loose);
    const full = plan({}, inv);
    // The duplicate is reported, not filed, so it must not appear in episodes.
    const p = { ...full, episodes: full.episodes.filter((e) => e.sourcePath !== loose.path) };

    const bare = validatePlan({ ...p, skipped: [{ path: loose.path, reason: "duplicate_unselected", detail: "smaller copy" }] }, inv);
    expect(rulesOf(bare)).toContain("duplicate_not_reported");

    const complete = validatePlan(
      {
        ...p,
        skipped: [
          {
            path: loose.path,
            reason: "duplicate_unselected",
            detail: "smaller copy of episode 3; batch copy selected",
            sizeBytes: loose.sizeBytes,
            duplicateOf: inv.files[2]!.path,
          },
        ],
      },
      inv,
    );
    if (!complete.ok) throw new Error(JSON.stringify(complete.violations, null, 2));
  });

  test("a source that is not in the inventory at all aborts", () => {
    const inv = inventory();
    const p = plan({}, inv);
    p.episodes[0] = { ...p.episodes[0]!, sourcePath: `${DL}/imaginary.mkv` };
    expect(rulesOf(validatePlan(p, inv))).toEqual(
      expect.arrayContaining(["unknown_source_file", "unaccounted_file"]),
    );
  });

  test("an episode ID that disagrees with the measured one aborts", () => {
    const inv = inventory();
    const p = plan({}, inv);
    p.episodes[0] = { ...p.episodes[0]!, episodeId: id(42) };
    expect(rulesOf(validatePlan(p, inv))).toContain("episode_id_mismatch");
  });
});

describe("titles and artwork", () => {
  test("an unsanitized filename title aborts", () => {
    const inv = inventory();
    const p = plan({}, inv);
    p.episodes[0] = { ...p.episodes[0]!, filenameTitle: 'Post-Enies Lobby 01: "The Escape"' };
    expect(rulesOf(validatePlan(p, inv))).toContain("unsanitized_title");
  });

  test("the exact title may keep the characters the filename cannot", () => {
    const inv = inventory();
    const p = plan({}, inv);
    p.episodes[0] = {
      ...p.episodes[0]!,
      title: 'Post-Enies Lobby 01: "The Escape"',
      filenameTitle: "Post-Enies Lobby 01 - 'The Escape'",
    };
    const result = validatePlan(p, inv);
    if (!result.ok) throw new Error(JSON.stringify(result.violations, null, 2));
    expect(result.targets[0]!.relPath).toBe(
      "One Pace/Season 04 - Post-Enies Lobby/One Pace - S04E01 - Post-Enies Lobby 01 - 'The Escape'.mkv",
    );
  });

  test("a poster frame that was never offered aborts", () => {
    const inv = inventory();
    const p = plan({}, inv);
    p.seasons[0] = { ...p.seasons[0]!, posterFrame: "frames/elsewhere/p25.png" };
    expect(rulesOf(validatePlan(p, inv))).toContain("unknown_frame");
  });

  test("a season with planned episodes but no artwork entry aborts", () => {
    const inv = inventory();
    expect(rulesOf(validatePlan(plan({ seasons: [] }, inv), inv))).toContain("missing_season_artwork");
  });

  test("an artwork entry for a season with no episodes aborts", () => {
    const inv = inventory();
    const p = plan({}, inv);
    p.seasons.push({ ...p.seasons[0]!, season: 7 });
    expect(rulesOf(validatePlan(p, inv))).toContain("missing_season_artwork");
  });

  test("empty frames are allowed only when no candidates exist", () => {
    const inv = inventory();
    const p = plan({}, inv);
    p.seasons[0] = { ...p.seasons[0]!, posterFrame: "", thumbFrame: "" };
    expect(rulesOf(validatePlan(p, inv))).toContain("missing_season_artwork");

    for (const f of inv.files) f.frames = [];
    const result = validatePlan(p, inv);
    if (!result.ok) throw new Error(JSON.stringify(result.violations, null, 2));
  });

  test("the One Pace season description is enforced verbatim", () => {
    const inv = inventory();
    const p = plan({}, inv);
    p.seasons[0] = { ...p.seasons[0]!, seasonDescription: "A One Pace edit of Post-Enies Lobby." };
    expect(rulesOf(validatePlan(p, inv))).toContain("season_description");
  });

  test("other local shows only need a non-empty description", () => {
    const inv = inventory({ show: { name: "Some Fan Edit", source: "local", existingSeasons: [1, 2, 3] } });
    const p = plan({ show: "Some Fan Edit" }, inv);
    p.seasons[0] = { ...p.seasons[0]!, seasonDescription: "Fan edit of the Post-Enies Lobby arc." };
    const result = validatePlan(p, inv);
    if (!result.ok) throw new Error(JSON.stringify(result.violations, null, 2));
    expect(
      rulesOf(validatePlan({ ...p, seasons: [{ ...p.seasons[0]!, seasonDescription: "  " }] }, inv)),
    ).toContain("season_description");
  });
});

describe("the plan is about this run and nothing else", () => {
  test("a mismatched runId, show or mode aborts", () => {
    const inv = inventory();
    expect(rulesOf(validatePlan(plan({ runId: "20000101-000000" }, inv), inv))).toContain("run_mismatch");
    expect(rulesOf(validatePlan(plan({ show: "One Piece" }, inv), inv))).toContain("show_mismatch");
    expect(rulesOf(validatePlan(plan({ mode: "tmdb" }, inv), inv))).toContain("mode_mismatch");
  });
});

describe("structural parsing", () => {
  test("an unknown field is rejected rather than ignored", () => {
    const result = parsePlan({ ...plan(), deleteFiles: ["/srv/media/everything"] });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.violations[0]!.rule).toBe("unknown_field");
      expect(result.violations[0]!.detail).toContain("deleteFiles");
    }
  });

  test("an unknown field on an episode entry is rejected too", () => {
    const p = plan() as unknown as { episodes: Record<string, unknown>[] };
    p.episodes[0]!.reencodeTo = "h265";
    expect(parsePlan(p).ok).toBe(false);
  });

  test.each([
    ["not an object", 42],
    ["a missing mode", { ...plan(), mode: undefined }],
    ["a bad mode", { ...plan(), mode: "transcode" }],
    ["episodes not an array", { ...plan(), episodes: {} }],
    ["a bad skip reason", { ...plan(), skipped: [{ path: "x", reason: "deleted", detail: "" }] }],
    ["a non-string warning", { ...plan(), warnings: [{ text: "hi" }] }],
    ["a fractional season", { ...plan(), episodes: [{ ...plan().episodes[0]!, season: 1.5 }] }],
  ])("rejects %s", (_label, raw) => {
    expect(parsePlan(raw).ok).toBe(false);
  });

  test("a valid plan round-trips through parsePlan unchanged", () => {
    const p = plan();
    const result = parsePlan(JSON.parse(JSON.stringify(p)));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.plan).toEqual(p);
  });
});
