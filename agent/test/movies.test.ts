import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildIndex, isMovieRootPath, parseMoviePath } from "../src/library.js";
import { toCatalogInput } from "../src/scan.js";
import { makeTestEnv, makeVideo, type TestEnv } from "./helpers.js";

describe("parseMoviePath", () => {
  test("parses standalone movies and franchise layouts", () => {
    expect(parseMoviePath("/srv/media/movies", "/srv/media/movies/Inception (2010).mkv")).toEqual({
      show: "Inception (2010)",
      title: "Inception (2010)",
      orderHint: null,
      yearHint: 2010,
    });

    expect(parseMoviePath("/srv/media/movies", "/srv/media/movies/MCU/Iron Man (2008).mkv")).toEqual({
      show: "MCU",
      title: "Iron Man (2008)",
      orderHint: null,
      yearHint: 2008,
    });

    expect(
      parseMoviePath(
        "/srv/media/movies",
        "/srv/media/movies/MCU/01 - Captain America (2011)/captain.america.1080p.mkv",
      ),
    ).toEqual({
      show: "MCU",
      title: "Captain America (2011)",
      orderHint: 1,
      yearHint: 2011,
    });
  });

  test("auto-detects a movies-named root or explicit movieRoots", () => {
    expect(isMovieRootPath("/srv/media/movies")).toBe(true);
    expect(isMovieRootPath("/srv/media/Movies")).toBe(true);
    expect(isMovieRootPath("/srv/media/tv-shows")).toBe(false);
    expect(isMovieRootPath("/srv/media/films", ["/srv/media/films"])).toBe(true);
  });
});

describe("buildIndex for movies", () => {
  let env: TestEnv;

  beforeEach(async () => {
    env = await makeTestEnv();
  });

  afterEach(async () => {
    await env.cleanup();
  });

  test("indexes franchise movies in chronological/explicit order with per-movie and fallback posters", async () => {
    const moviesRoot = join(env.root, "movies");
    await mkdir(moviesRoot, { recursive: true });

    // Franchise with 3 movies (out of alphabetical order vs release year)
    await makeVideo(join(moviesRoot, "MCU", "The Avengers (2012).mkv"), 1);
    await makeVideo(join(moviesRoot, "MCU", "Iron Man (2008).mkv"), 1);
    await makeVideo(join(moviesRoot, "MCU", "Thor (2011)", "thor.2011.1080p.mkv"), 1);
    // Franchise fallback poster + individual movie poster for Thor
    await writeFile(join(moviesRoot, "MCU", "poster.jpg"), "franchise-poster");
    await writeFile(join(moviesRoot, "MCU", "Thor (2011)", "poster.jpg"), "thor-poster");

    // Standalone movie
    await makeVideo(join(moviesRoot, "Inception (2010).mkv"), 1);

    // Series alongside movies
    await makeVideo(
      join(env.library, "Silo", "Season 01", "Silo - S01E01 - Freedom Day.mkv"),
      1,
    );

    const config = { ...env.config, movieRoots: [moviesRoot] };
    const { index, skipped } = await buildIndex(config, { probe: false });
    expect(skipped).toEqual([]);

    const mcu = index.entries
      .filter((e) => e.show === "MCU")
      .sort((a, b) => a.episode - b.episode);
    expect(mcu.map((e) => ({ title: e.title, mediaType: e.mediaType, season: e.season, episode: e.episode }))).toEqual([
      { title: "Iron Man (2008)", mediaType: "movie", season: 0, episode: 1 },
      { title: "Thor (2011)", mediaType: "movie", season: 0, episode: 2 },
      { title: "The Avengers (2012)", mediaType: "movie", season: 0, episode: 3 },
    ]);
    expect(mcu[0]!.artwork.poster).toBe("MCU/poster.jpg");
    expect(mcu[0]!.artwork.thumb).toBeUndefined();
    expect(mcu[1]!.artwork.poster).toBe("MCU/Thor (2011)/poster.jpg");
    expect(mcu[1]!.artwork.thumb).toBe("MCU/poster.jpg");
    expect(mcu[2]!.artwork.poster).toBe("MCU/poster.jpg");
    expect(mcu[2]!.artwork.thumb).toBeUndefined();

    const inception = index.entries.find((e) => e.show === "Inception (2010)");
    expect(inception?.mediaType).toBe("movie");
    expect(inception?.title).toBe("Inception (2010)");
    expect(toCatalogInput(inception!).mediaType).toBe("movie");

    const silo = index.entries.find((e) => e.show === "Silo");
    expect(silo?.mediaType).toBe("series");
    expect(toCatalogInput(silo!).mediaType).toBe("series");
  });

  test("respects leading numeric prefixes over release year", async () => {
    const moviesRoot = join(env.root, "movies");
    await mkdir(moviesRoot, { recursive: true });
    await makeVideo(join(moviesRoot, "MCU", "01 - Captain America (2011).mkv"), 1);
    await makeVideo(join(moviesRoot, "MCU", "02 - Iron Man (2008).mkv"), 1);

    const config = { ...env.config, libraryRoots: [...env.config.libraryRoots, moviesRoot] };
    const { index } = await buildIndex(config, { probe: false });
    const mcu = index.entries
      .filter((e) => e.show === "MCU")
      .sort((a, b) => a.episode - b.episode);
    expect(mcu.map((e) => e.title)).toEqual(["Captain America (2011)", "Iron Man (2008)"]);
  });
});
