/**
 * The automatic download window.
 *
 * The rule is "the next 20 unwatched episodes of each show, in show order", so the
 * cases that matter are the ones where "next 20" is not simply the first 20 rows of a
 * table: a part-watched season, a window that runs over a season boundary, a window
 * that runs off the end of the catalog, the other device moving the window, and a
 * device that does not have room for what the rule asks for.
 *
 * The Kotlin mirror in android/.../DownloadWindowTest.kt asserts the same cases, so the
 * phone and the tablet cannot drift apart.
 */
import { describe, expect, test } from "bun:test";
import {
  WINDOW_SIZE,
  planDownloads,
  prunable,
  targetSet,
  type WindowEpisode,
} from "../src/window.js";

const id = (season: number, episode: number) =>
  `${String(season).padStart(2, "0")}${String(episode).padStart(2, "0")}`.repeat(16);

function ep(
  season: number,
  episode: number,
  over: Partial<WindowEpisode> = {},
): WindowEpisode {
  return {
    id: id(season, episode),
    show: "One Piece",
    season,
    episode,
    sizeBytes: 1_000_000_000,
    availableOnPc: true,
    removedAt: null,
    ...over,
  };
}

/** A show with `seasons` seasons of `per` episodes each. */
function library(seasons: number, per: number): WindowEpisode[] {
  const out: WindowEpisode[] = [];
  for (let s = 1; s <= seasons; s++) for (let e = 1; e <= per; e++) out.push(ep(s, e));
  return out;
}

const watchedUpTo = (season: number, episode: number) => (episodeId: string) => {
  const found = /^(\d{2})(\d{2})/.exec(episodeId);
  if (!found) return false;
  const s = Number(found[1]);
  const e = Number(found[2]);
  return s < season || (s === season && e <= episode);
};

const none = () => false;

describe("targetSet", () => {
  test("a fresh library takes the first 20 in show order", () => {
    const target = targetSet({ episodes: library(3, 24), watched: none });
    expect(target).toHaveLength(WINDOW_SIZE);
    expect(target[0]!.season).toBe(1);
    expect(target[0]!.episode).toBe(1);
    expect(target[WINDOW_SIZE - 1]!.episode).toBe(20);
  });

  test("mid-season: the window starts at the next unwatched episode", () => {
    // Watched season 1 up to episode 8.
    const target = targetSet({ episodes: library(3, 24), watched: watchedUpTo(1, 8) });
    expect(target).toHaveLength(WINDOW_SIZE);
    expect(target[0]!.season).toBe(1);
    expect(target[0]!.episode).toBe(9);
    // 9..24 of season 1 is 16 episodes, so it reaches into season 2.
    expect(target[WINDOW_SIZE - 1]!.season).toBe(2);
    expect(target[WINDOW_SIZE - 1]!.episode).toBe(4);
  });

  test("the last episode of a season: the window runs straight into the next one", () => {
    const target = targetSet({ episodes: library(3, 24), watched: watchedUpTo(1, 23) });
    expect(target[0]).toMatchObject({ season: 1, episode: 24 });
    expect(target[1]).toMatchObject({ season: 2, episode: 1 });
    expect(target).toHaveLength(WINDOW_SIZE);
  });

  test("a watched gap in the middle is skipped, not counted", () => {
    const episodes = library(1, 24);
    const skipped = new Set([id(1, 3), id(1, 4)]);
    const target = targetSet({ episodes, watched: (e) => skipped.has(e) });
    expect(target.map((e) => e.episode)).toEqual([1, 2, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22]);
  });

  test("no next season: the window is simply shorter than 20", () => {
    // One season of 10, all unwatched. There is nothing else to pull in.
    const target = targetSet({ episodes: library(1, 10), watched: none });
    expect(target).toHaveLength(10);
    expect(target[9]).toMatchObject({ season: 1, episode: 10 });
  });

  test("a fully watched show contributes nothing", () => {
    const target = targetSet({ episodes: library(2, 5), watched: () => true });
    expect(target).toEqual([]);
  });

  test("episodes deleted from the PC are skipped, so the window never parks on a hole", () => {
    const episodes = library(1, 24).map((e) =>
      e.episode <= 2 ? { ...e, availableOnPc: false, removedAt: 1000 } : e,
    );
    const target = targetSet({ episodes, watched: none });
    expect(target[0]!.episode).toBe(3);
    expect(target).toHaveLength(WINDOW_SIZE);
  });

  test("each show gets its own window", () => {
    const episodes = [
      ...library(1, 30),
      ...library(1, 30).map((e) => ({ ...e, show: "Frieren", id: `f${e.id.slice(1)}` })),
    ];
    const target = targetSet({ episodes, watched: none });
    expect(target.filter((e) => e.show === "One Piece")).toHaveLength(WINDOW_SIZE);
    expect(target.filter((e) => e.show === "Frieren")).toHaveLength(WINDOW_SIZE);
  });

  test("show order is by season then episode, not by catalog order", () => {
    // Deliberately shuffled input.
    const episodes = [ep(2, 1), ep(1, 2), ep(1, 1), ep(2, 2)];
    const target = targetSet({ episodes, watched: none, size: 4 });
    expect(target.map((e) => [e.season, e.episode])).toEqual([
      [1, 1],
      [1, 2],
      [2, 1],
      [2, 2],
    ]);
  });
});

describe("the other device advancing progress", () => {
  test("the window slides forward without this device playing anything", () => {
    const episodes = library(2, 24);

    const before = targetSet({ episodes, watched: none });
    expect(before[0]!.episode).toBe(1);
    expect(before.at(-1)).toMatchObject({ season: 1, episode: 20 });

    // The tablet watches 1-3; this device re-syncs and recomputes.
    const after = targetSet({ episodes, watched: watchedUpTo(1, 3) });
    expect(after[0]).toMatchObject({ season: 1, episode: 4 });
    expect(after.at(-1)).toMatchObject({ season: 1, episode: 23 });
  });

  test("what the other device watched becomes prunable here", () => {
    const episodes = library(2, 24);
    const have = [id(1, 1), id(1, 2), id(1, 3), id(1, 4)];

    // Nothing to prune while they are all still in the window.
    expect(prunable(have, targetSet({ episodes, watched: none }))).toEqual([]);

    // The tablet finished 1-3; this device should drop its copies.
    const after = targetSet({ episodes, watched: watchedUpTo(1, 3) });
    expect(prunable(have, after)).toEqual([id(1, 1), id(1, 2), id(1, 3)].sort());
  });

  test("an episode in an earlier season the window has passed is prunable", () => {
    const episodes = library(3, 24);
    const target = targetSet({ episodes, watched: watchedUpTo(2, 24) });
    expect(prunable([id(1, 5)], target)).toEqual([id(1, 5)]);
  });
});

describe("planDownloads", () => {
  const GB = 1024 * 1024 * 1024;

  test("everything fits: the whole target set is fetched", () => {
    const target = targetSet({ episodes: library(1, 5), watched: none }).map((e) => ({
      ...e,
      sizeBytes: GB,
    }));
    const plan = planDownloads({
      target,
      have: new Set(),
      freeBytes: 100 * GB,
      reserveBytes: 2 * GB,
    });
    expect(plan.fetch).toHaveLength(5);
    expect(plan.skippedForSpace).toEqual([]);
    expect(plan.shortfallBytes).toBe(0);
  });

  test("low storage: fetch in show order as far as it fits, and report the rest", () => {
    const target = targetSet({ episodes: library(1, 10), watched: none }).map((e) => ({
      ...e,
      sizeBytes: GB,
    }));
    const plan = planDownloads({
      target,
      have: new Set(),
      freeBytes: 5 * GB,
      reserveBytes: 2 * GB,
    });

    // 3 GB usable, 1 GB each.
    expect(plan.fetch.map((e) => e.episode)).toEqual([1, 2, 3]);
    expect(plan.skippedForSpace).toHaveLength(7);
    // The shortfall covers the whole target set, not just the first episode that missed.
    expect(plan.shortfallBytes).toBe(7 * GB);
  });

  test("a later episode is never taken ahead of an earlier one that did not fit", () => {
    const target = [
      { ...ep(1, 1), sizeBytes: 10 * GB },
      { ...ep(1, 2), sizeBytes: 1 * GB },
    ];
    const plan = planDownloads({
      target,
      have: new Set(),
      freeBytes: 5 * GB,
      reserveBytes: 0,
    });
    // Episode 2 would have fitted; taking it would mean watching out of order.
    expect(plan.fetch).toEqual([]);
    expect(plan.skippedForSpace).toHaveLength(2);
  });

  test("no room at all is a notice, not a failure", () => {
    const target = targetSet({ episodes: library(1, 3), watched: none });
    const plan = planDownloads({
      target,
      have: new Set(),
      freeBytes: 1 * GB,
      reserveBytes: 2 * GB,
    });
    expect(plan.fetch).toEqual([]);
    expect(plan.shortfallBytes).toBeGreaterThan(0);
  });

  test("the reserve is never spent", () => {
    const target = [{ ...ep(1, 1), sizeBytes: 3 * GB }];
    const plan = planDownloads({
      target,
      have: new Set(),
      freeBytes: 4 * GB,
      reserveBytes: 2 * GB,
    });
    expect(plan.fetch).toEqual([]);
  });

  test("what is already on disk costs nothing", () => {
    const target = targetSet({ episodes: library(1, 3), watched: none }).map((e) => ({
      ...e,
      sizeBytes: 3 * GB,
    }));
    const plan = planDownloads({
      target,
      have: new Set([target[0]!.id, target[1]!.id]),
      freeBytes: 5 * GB,
      reserveBytes: 0,
    });
    expect(plan.alreadyHave).toHaveLength(2);
    expect(plan.fetch).toHaveLength(1);
  });

  test("a resumed download only needs its remaining bytes", () => {
    const target = [{ ...ep(1, 1), sizeBytes: 10 * GB }];
    const plan = planDownloads({
      target,
      have: new Set(),
      freeBytes: 3 * GB,
      reserveBytes: 0,
      // 8 GB of it is already on disk.
      partialBytes: () => 8 * GB,
    });
    expect(plan.fetch).toHaveLength(1);
  });

  test("an episode with no known size is costed at a sane default", () => {
    const target = [{ ...ep(1, 1), sizeBytes: 0 }];
    const plan = planDownloads({ target, have: new Set(), freeBytes: 100 * GB, reserveBytes: 0 });
    expect(plan.fetch).toHaveLength(1);

    const tight = planDownloads({ target, have: new Set(), freeBytes: 1024, reserveBytes: 0 });
    expect(tight.fetch).toEqual([]);
  });
});
