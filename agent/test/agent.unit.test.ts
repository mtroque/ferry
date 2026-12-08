import { describe, expect, test, afterEach, beforeEach } from "bun:test";
import { join } from "node:path";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { crc32Hex, crc32OfBytes, crc32OfFile, crcFromFilename } from "../src/crc32.js";
import { parseAgentConfig } from "../src/config.js";
import { buildPrompt, extractFencedJson, extractPlan, loadPromptTemplates } from "../src/maintain/claude.js";
import { deriveNameFromFilename } from "../src/maintain/inventory.js";
import { POSTER_LAYOUT, THUMB_LAYOUT, renderArgs } from "../src/maintain/artwork.js";
import { episodeNfo, seasonNfo } from "../src/maintain/nfo.js";
import { listSeasons, parseLibraryPath, titleFromFilename } from "../src/library.js";
import { parseRange } from "../src/serve.js";
import { formatRunId, runPaths, RUN_ID_PATTERN } from "../src/paths.js";
import { parseArgs } from "../src/cli.js";
import type { Inventory } from "@ferry/shared";
import { makeTestEnv, type TestEnv } from "./helpers.js";

describe("crc32", () => {
  test("matches the known check value", () => {
    // The IEEE CRC32 of "123456789" is CBF43926 — the standard check vector.
    expect(crc32Hex(crc32OfBytes(new TextEncoder().encode("123456789")))).toBe("CBF43926");
    expect(crc32Hex(crc32OfBytes(new Uint8Array(0)))).toBe("00000000");
  });

  test("computes over a real file in streaming chunks", async () => {
    const env = await makeTestEnv();
    try {
      const path = join(env.root, "x.bin");
      const bytes = new Uint8Array(3 * 1024 * 1024).map((_, i) => (i * 7 + 3) & 0xff);
      await writeFile(path, bytes);
      expect(await crc32OfFile(path)).toBe(crc32Hex(crc32OfBytes(bytes)));
    } finally {
      await env.cleanup();
    }
  });

  test.each([
    ["[One Pace][496-498] Post-Enies Lobby 01 [1080p][8A2F19C3].mkv", "8A2F19C3"],
    ["[SubsPlease] Show - 01 (1080p) [abcd1234].mkv", "ABCD1234"],
    ["Show 01 8A2F19C3.mkv", "8A2F19C3"],
    ["Show - S01E01 - Title.mkv", null],
    ["Show 20261208 recap.mkv", null],
  ])("parses %s", (name, expected) => {
    expect(crcFromFilename(name)).toBe(expected);
  });
});

describe("arc names derived from filenames", () => {
  test.each([
    ["[One Pace][496-498] Post-Enies Lobby 01 [1080p][8A2F19C3].mkv", "Post-Enies Lobby"],
    ["[One Pace][301] Enies Lobby 05 [1080p][ABCD1234].mkv", "Enies Lobby"],
    ["Water 7 12.mkv", "Water 7"],
    ["[Group][1080p][ABCD1234].mkv", null],
  ])("%s -> %s", (name, expected) => {
    expect(deriveNameFromFilename(name)).toBe(expected);
  });

  test("derives the longer name from a Post-Enies Lobby file, which is what makes the substring rule bite", () => {
    const derived = deriveNameFromFilename("[One Pace][496-498] Post-Enies Lobby 01 [1080p][8A2F19C3].mkv");
    expect(derived).toBe("Post-Enies Lobby");
    expect(derived).not.toBe("Enies Lobby");
  });
});

describe("listSeasons", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ferry-seasons-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("sees both naming forms, so an existing season can never be refiled into", async () => {
    for (const dir of [
      "Season 01",
      "Season 02 - Orange Town",
      "Season 19 - Enies Lobby",
      "Season 7 - Arlong Park - Part 2",
      // Not seasons.
      "Specials",
      "Season 01 Extras",
      "extras",
    ]) {
      await mkdir(join(root, dir), { recursive: true });
    }
    // A file, not a directory, must not count.
    await writeFile(join(root, "Season 99"), "not a directory");

    // Before the grammar was relaxed this returned only [1], which made every
    // arc-named season look free to file into.
    expect(await listSeasons(root)).toEqual([1, 2, 7, 19]);
  });

  test("the same season under both forms is reported once", async () => {
    await mkdir(join(root, "Season 04"), { recursive: true });
    await mkdir(join(root, "Season 04 - Arabasta"), { recursive: true });
    expect(await listSeasons(root)).toEqual([4]);
  });

  test("a missing show folder is empty, not an error", async () => {
    expect(await listSeasons(join(root, "nope"))).toEqual([]);
  });
});

describe("library path parsing", () => {
  test.each([
    [
      "/lib/One Pace/Season 04/One Pace - S04E01 - Post-Enies Lobby 01.mkv",
      { show: "One Pace", season: 4, seasonTitle: null, seasonDir: "Season 04", episode: 1 },
    ],
    [
      "/lib/Show/Season 12/Show - s12e03 - x.mkv",
      { show: "Show", season: 12, seasonTitle: null, seasonDir: "Season 12", episode: 3 },
    ],
    [
      "/lib/Show/Season 01/no tag here.mkv",
      { show: "Show", season: 1, seasonTitle: null, seasonDir: "Season 01", episode: null },
    ],
    // The arc-split form my One Pace library actually uses. The old strict pattern
    // made every one of these invisible.
    [
      "/lib/One Pace/Season 19 - Enies Lobby/One Pace - S19E12 - Pirates vs. CP9.mkv",
      {
        show: "One Pace",
        season: 19,
        seasonTitle: "Enies Lobby",
        seasonDir: "Season 19 - Enies Lobby",
        episode: 12,
      },
    ],
    // Unpadded, and an arc title that itself contains a dash.
    [
      "/lib/One Pace/Season 7 - Arlong Park - Part 2/One Pace - S07E03 - x.mkv",
      {
        show: "One Pace",
        season: 7,
        seasonTitle: "Arlong Park - Part 2",
        seasonDir: "Season 7 - Arlong Park - Part 2",
        episode: 3,
      },
    ],
  ])("parses %s", (path, expected) => {
    expect(parseLibraryPath("/lib", path)).toEqual(expected);
  });

  test.each([
    // No separator, so this is one odd season name rather than a titled season.
    ["/lib", "/lib/Show/Season 01 Extras/x.mkv"],
    // A dash with no title after it.
    ["/lib", "/lib/Show/Season 01 - /x.mkv"],
  ])("refuses a malformed season folder %s", (root, path) => {
    expect(parseLibraryPath(root, path)).toBeNull();
  });

  test.each([
    ["/lib", "/lib/Show/loose.mkv"],
    ["/lib", "/lib/loose.mkv"],
    ["/lib", "/lib/Show/Specials/x.mkv"],
    ["/lib", "/elsewhere/Show/Season 01/x.mkv"],
  ])("refuses to guess at %s", (root, path) => {
    expect(parseLibraryPath(root, path)).toBeNull();
  });

  test("titles come from the filename shape when there is no NFO", () => {
    expect(titleFromFilename("/lib/Show/Season 04/Show - S04E01 - Post-Enies Lobby 01.mkv")).toBe(
      "Post-Enies Lobby 01",
    );
    expect(titleFromFilename("/lib/Show/Season 04/weird name.mkv")).toBe("weird name");
  });
});

describe("Range handling", () => {
  test.each([
    ["bytes=0-99", 1000, { start: 0, end: 99 }],
    ["bytes=100-", 1000, { start: 100, end: 999 }],
    ["bytes=0-", 1000, { start: 0, end: 999 }],
    ["bytes=-100", 1000, { start: 900, end: 999 }],
    ["bytes=0-5000", 1000, { start: 0, end: 999 }],
    ["  bytes=10-20  ", 1000, { start: 10, end: 20 }],
  ])("parses %s", (header, size, expected) => {
    expect(parseRange(header, size)).toEqual(expected);
  });

  test("absent means a full-body response, not an error", () => {
    expect(parseRange(undefined, 1000)).toBeNull();
  });

  test.each([
    ["bytes=1000-", 1000],
    ["bytes=1001-2000", 1000],
    ["bytes=50-20", 1000],
    ["bytes=-0", 1000],
    ["bytes=", 1000],
    ["items=0-10", 1000],
    ["bytes=0-10, 20-30", 1000],
  ])("rejects %s as unsatisfiable", (header, size) => {
    expect(parseRange(header, size)).toBe("unsatisfiable");
  });
});

describe("NFO writing", () => {
  test("a local-mode episode NFO carries only the four verified fields", () => {
    const xml = episodeNfo({ title: "Post-Enies Lobby 01", showTitle: "One Pace", season: 4, episode: 1 });
    expect(xml).toContain("<title>Post-Enies Lobby 01</title>");
    expect(xml).toContain("<showtitle>One Pace</showtitle>");
    expect(xml).toContain("<season>4</season>");
    expect(xml).toContain("<episode>1</episode>");
    for (const invented of ["<plot>", "<rating>", "<actor>", "<aired>"]) {
      expect(xml).not.toContain(invented);
    }
  });

  test("tmdb mode may add the overview and air date, and nothing else", () => {
    const xml = episodeNfo({
      title: "Winter Is Coming",
      showTitle: "Game of Thrones",
      season: 1,
      episode: 1,
      overview: "Ned Stark is torn between his family and an old friend.",
      airedDate: "2011-04-17",
      tmdbEpisodeId: 63056,
    });
    expect(xml).toContain("<aired>2011-04-17</aired>");
    expect(xml).toContain('<uniqueid type="tmdb">63056</uniqueid>');
    expect(xml).not.toContain("<rating>");
  });

  test("the unsanitized title goes in the NFO, XML-escaped", () => {
    const xml = episodeNfo({ title: 'Episode 3: "The Fall" & after', showTitle: "A & B", season: 1, episode: 3 });
    expect(xml).toContain("<title>Episode 3: &quot;The Fall&quot; &amp; after</title>");
    expect(xml).toContain("<showtitle>A &amp; B</showtitle>");
  });

  test("season NFOs carry the number, title and description", () => {
    const xml = seasonNfo({ season: 4, title: "Post-Enies Lobby", description: "One Pace edit of the Post-Enies Lobby arc." });
    expect(xml).toContain("<seasonnumber>4</seasonnumber>");
    expect(xml).toContain("<title>Post-Enies Lobby</title>");
    expect(xml).toContain("<plot>One Pace edit of the Post-Enies Lobby arc.</plot>");
  });
});

describe("artwork layout", () => {
  test("poster and thumb are the documented sizes", () => {
    expect([POSTER_LAYOUT.width, POSTER_LAYOUT.height]).toEqual([1000, 1500]);
    expect([THUMB_LAYOUT.width, THUMB_LAYOUT.height]).toEqual([1280, 720]);
  });

  test("the title is rendered with caption:, which wraps and scales to the box", () => {
    const args = renderArgs({
      magickPath: "magick",
      font: "/fonts/DejaVuSans-Bold.ttf",
      frame: "frames/x/p25.png",
      seasonTitle: "Post-Enies Lobby",
      showName: "One Pace",
      out: "poster.jpg",
      layout: POSTER_LAYOUT,
    });
    expect(args).toContain("caption:Post-Enies Lobby");
    expect(args).toContain("caption:One Pace");
    // The caption box is fixed, so a long arc title cannot overflow it.
    expect(args).toContain(`${POSTER_LAYOUT.titleBox.width}x${POSTER_LAYOUT.titleBox.height}`);
    expect(args).toContain("/fonts/DejaVuSans-Bold.ttf");
    // cover-fit, never letterboxed
    expect(args).toContain("1000x1500^");
    // and nothing here touches video
    expect(args.join(" ")).not.toMatch(/ffmpeg|-c:v|-crf/);
  });
});

describe("claude output parsing", () => {
  const plan = { runId: "x", show: "y", mode: "local", episodes: [], skipped: [], seasons: [], warnings: [] };

  test("prefers a structured-output field on the envelope", () => {
    const out = extractPlan(JSON.stringify({ type: "result", structured_output: plan }));
    expect(out.value).toEqual(plan);
    expect(out.via).toContain("structured_output");
  });

  test("parses a result string that is itself JSON", () => {
    const out = extractPlan(JSON.stringify({ result: JSON.stringify(plan) }));
    expect(out.value).toEqual(plan);
  });

  test("extracts a fenced block from inside the result string", () => {
    const text = ["Here you go.", "", "```json", JSON.stringify(plan), "```"].join("\n");
    expect(extractPlan(JSON.stringify({ result: text })).value).toEqual(plan);
  });

  test("falls back to a fenced block in plain-text output", () => {
    expect(extractPlan(`prose\n\n\`\`\`json\n${JSON.stringify(plan)}\n\`\`\``).value).toEqual(plan);
  });

  test("rejects output with no plan, two plans, or an error envelope", () => {
    expect(() => extractPlan(JSON.stringify({ result: "I am not sure." }))).toThrow(/no plan/);
    expect(() => extractPlan("just prose")).toThrow(/neither a JSON envelope nor a fenced/);
    expect(() =>
      extractPlan(`\`\`\`json\n${JSON.stringify(plan)}\n\`\`\`\n\`\`\`json\n${JSON.stringify(plan)}\n\`\`\``),
    ).toThrow(/exactly one fenced/);
    expect(() => extractPlan(JSON.stringify({ is_error: true, result: "rate limited" }))).toThrow(/reported an error/);
  });

  test("a fenced block that is not JSON is an error, not a silent null", () => {
    expect(() => extractFencedJson("```json\n{not json}\n```")).toThrow(/not valid JSON/);
    expect(extractFencedJson("no fences here")).toBeNull();
  });
});

describe("prompt building", () => {
  const inventory: Inventory = {
    runId: "20261208-013200",
    mode: "local",
    show: { name: "One Pace", source: "local", existingSeasons: [1, 2, 3] },
    rules: "Only Thriller Bark this run.",
    knownNames: ["One Pace", "Enies Lobby", "Post-Enies Lobby"],
    downloadsRoot: "/dl",
    libraryRoot: "/lib",
    existingRelPaths: [],
    files: [],
  };

  test("substitutes the run's facts into the template", async () => {
    const templates = await loadPromptTemplates("local");
    const prompt = buildPrompt(templates, inventory, { includeSchema: false });
    expect(prompt).toContain("20261208-013200");
    expect(prompt).toContain("Only Thriller Bark this run.");
    expect(prompt).toContain("- Post-Enies Lobby");
    // Existing seasons are 1-3, so the next one is 4.
    expect(prompt).toContain("**4**");
    expect(prompt).not.toMatch(/\{\{[A-Z_]+\}\}/);
  });

  test("includes the JSON schema only when the CLI cannot validate it itself", async () => {
    const templates = await loadPromptTemplates("local");
    expect(buildPrompt(templates, inventory, { includeSchema: false })).not.toContain('"additionalProperties"');
    expect(buildPrompt(templates, inventory, { includeSchema: true })).toContain('"additionalProperties"');
  });

  test("a retry prompt lists the violations and asks for a whole plan", async () => {
    const templates = await loadPromptTemplates("local");
    const prompt = buildPrompt(templates, inventory, {
      includeSchema: false,
      retryErrors: [{ rule: "episode_gap", detail: "season 4 is missing episode 2", path: "x.mkv" }],
    });
    expect(prompt).toContain("Your previous plan was rejected");
    expect(prompt).toContain("episode_gap");
    expect(prompt).toContain("season 4 is missing episode 2");
    expect(prompt).toContain("do not return a patch");
  });

  test("both mode templates load and say what they are", async () => {
    expect((await loadPromptTemplates("local")).mode).toContain("local");
    expect((await loadPromptTemplates("tmdb")).mode).toContain("TMDB");
  });
});

describe("state paths", () => {
  test("run ids sort chronologically and round-trip the pattern", () => {
    const a = formatRunId(new Date(2026, 11, 8, 1, 32, 0));
    const b = formatRunId(new Date(2026, 11, 8, 1, 32, 1));
    expect(a).toBe("20261208-013200");
    expect(RUN_ID_PATTERN.test(a)).toBe(true);
    expect([b, a].sort()).toEqual([a, b]);
  });

  test("every run artefact lives under the state directory", () => {
    const paths = runPaths("/state", "20261208-013200");
    for (const p of [paths.dir, paths.scratch, paths.log, paths.renames, paths.undo, paths.plan, paths.inventory]) {
      expect(p.startsWith("/state/")).toBe(true);
    }
  });
});

describe("config validation", () => {
  const base = {
    libraryRoots: ["/srv/media"],
    downloadsRoot: "/srv/downloads",
    server: { url: "https://ferry-server.vercel.app/", token: `pc-agent.${"A".repeat(43)}` },
  };

  test("defaults are the documented ones", () => {
    const config = parseAgentConfig({ ...base, stateDir: "/var/ferry" }, "t");
    expect(config.server.url).toBe("https://ferry-server.vercel.app");
    expect(config.serve).toEqual({ host: "127.0.0.1", port: 8788 });
    expect(config.keepRuns).toBe(30);
    expect(config.claudePath).toBe("claude");
    expect(config.tmdbApiKey).toBe("");
    // Derived from the token rather than configured separately, so the two can never
    // disagree about who this agent is.
    expect(config.deviceId).toBe("pc-agent");
    expect(config.server.protectionBypass).toBe("");
    expect(config.daemon).toEqual({ rescanMinutes: 180 });
  });

  test("rejects a token that is not <device-id>.<secret>", () => {
    for (const token of ["agent-token-0123456789abcdef", "pc-agent.", ".secret", "pc-agent.short"]) {
      expect(() =>
        parseAgentConfig({ ...base, stateDir: "/var/ferry", server: { ...base.server, token } }, "t"),
      ).toThrow(/<device-id>\.<secret>/);
    }
  });

  test("refuses a state directory inside a library root", () => {
    expect(() => parseAgentConfig({ ...base, stateDir: "/srv/media/.ferry" }, "t")).toThrow(/must not be inside/);
    expect(() => parseAgentConfig({ ...base, stateDir: "/srv/media" }, "t")).toThrow(/must not be inside/);
    // ...and the other way round, which would put the library inside the state dir.
    expect(() => parseAgentConfig({ ...base, libraryRoots: ["/var/ferry/media"], stateDir: "/var/ferry" }, "t")).toThrow(
      /must not be inside/,
    );
  });

  test.each([
    ["no library roots", { ...base, libraryRoots: [] }],
    ["no downloads root", { libraryRoots: ["/a"], server: base.server }],
    ["no server", { libraryRoots: ["/a"], downloadsRoot: "/b" }],
    ["no token", { ...base, server: { url: "http://x" } }],
  ])("rejects %s", (_label, raw) => {
    expect(() => parseAgentConfig({ ...(raw as object), stateDir: "/var/ferry" }, "t")).toThrow();
  });
});

describe("CLI argument parsing", () => {
  test("flags, values and positionals", () => {
    const args = parseArgs(["maintain", "--show", "One Pace", "--rules", "Only Thriller Bark", "--no-register"]);
    expect(args.command).toBe("maintain");
    expect(args.flags.get("show")).toBe("One Pace");
    expect(args.flags.get("rules")).toBe("Only Thriller Bark");
    expect(args.flags.get("no-register")).toBe(true);
  });

  test("a run id stays positional", () => {
    const args = parseArgs(["undo", "20261208-013200"]);
    expect(args.command).toBe("undo");
    expect(args.positional).toEqual(["20261208-013200"]);
  });
});
