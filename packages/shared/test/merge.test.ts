import { describe, expect, test } from "bun:test";
import {
  WATCHED_THRESHOLD,
  applyEvent,
  applyEvents,
  crossesWatchedThreshold,
  initialState,
  parseSyncEvent,
} from "../src/sync.js";
import type { EpisodeState, SyncEvent } from "../src/types.js";

const ID = "a".repeat(64);
const DEVICE = "pixel-8";

const progress = (positionMs: number, durationMs: number, at: number): SyncEvent => ({
  type: "progress", episodeId: ID, positionMs, durationMs, at, deviceId: DEVICE,
});
const watched = (at: number): SyncEvent => ({ type: "watched", episodeId: ID, at });
const unwatched = (at: number): SyncEvent => ({ type: "unwatched", episodeId: ID, at });

const fresh = () => initialState(ID);
const fold = (...events: SyncEvent[]): EpisodeState => applyEvents(fresh(), events);

describe("progress: furthest position wins", () => {
  test("a further position wins", () => {
    const s = fold(progress(1000, 100_000, 10), progress(2000, 100_000, 20));
    expect(s.positionMs).toBe(2000);
    expect(s.at).toBe(20);
  });

  test("an earlier position cannot rewind progress even with a newer timestamp", () => {
    // Tablet locked at 05:00, phone watches to 18:00, tablet later unlocks and syncs 05:00.
    const s = fold(progress(50_000, 100_000, 200), progress(1000, 100_000, 500));
    expect(s.positionMs).toBe(50_000);
    expect(s.at).toBe(200);
  });

  test("a further position arriving with an older timestamp still wins", () => {
    // Tablet synced 05:00 while phone was offline at 18:00; phone catches up later.
    const s = fold(progress(1000, 100_000, 500), progress(50_000, 100_000, 200));
    expect(s.positionMs).toBe(50_000);
    expect(s.at).toBe(500);
  });

  test("a duplicate event changes nothing and reports no change", () => {
    const once = fold(progress(1000, 100_000, 10));
    expect(applyEvent(once, progress(1000, 100_000, 10))).toBeNull();
    // An earlier or equal position at any timestamp is a no-op.
    expect(applyEvent(once, progress(500, 100_000, 20))).toBeNull();
  });

  test("replaying a whole batch out of order converges on the same state", () => {
    const batch = [progress(1000, 100_000, 10), progress(40_000, 100_000, 50), progress(20_000, 100_000, 30)];
    const forwards = fold(...batch);
    const backwards = fold(...[...batch].reverse());
    const twice = fold(...batch, ...batch);
    expect(forwards.positionMs).toBe(40_000);
    expect(backwards.positionMs).toBe(40_000);
    expect(twice.positionMs).toBe(40_000);
    expect(forwards).toEqual(backwards);
    expect(forwards).toEqual(twice);
  });

  test("duration is carried with the position it was measured against", () => {
    const s = fold(progress(1000, 100_000, 10), progress(2000, 120_000, 20));
    expect(s.durationMs).toBe(120_000);
  });

  test("an event at `at: 0` still applies to a fresh state", () => {
    expect(applyEvent(fresh(), progress(5, 100, 0))).not.toBeNull();
  });
});

describe("progress implies watched at the threshold", () => {
  test(`${WATCHED_THRESHOLD * 100}% marks it watched`, () => {
    const s = fold(progress(90_000, 100_000, 10));
    expect(s.watched).toBe(true);
    expect(s.watchedAt).toBe(10);
  });

  test("just below the threshold does not", () => {
    expect(fold(progress(89_999, 100_000, 10)).watched).toBe(false);
  });

  test("a zero duration never marks anything watched", () => {
    expect(crossesWatchedThreshold(0, 0)).toBe(false);
    expect(fold(progress(0, 0, 10)).watched).toBe(false);
  });

  test("a further progress event arriving late still marks watched", () => {
    const s = fold(progress(1000, 100_000, 200), progress(99_000, 100_000, 100));
    expect(s.watched).toBe(true);
    expect(s.positionMs).toBe(99_000);
  });

  test("an earlier progress event after finishing leaves both position and watched intact", () => {
    const s = fold(progress(95_000, 100_000, 10), progress(5_000, 100_000, 20));
    expect(s.positionMs).toBe(95_000);
    expect(s.watched).toBe(true);
  });
});

describe("watched is sticky", () => {
  test("an explicit newer unwatched resets it", () => {
    const s = fold(watched(10), unwatched(20));
    expect(s.watched).toBe(false);
    expect(s.watchedAt).toBe(20);
  });

  test("an older unwatched does not", () => {
    expect(fold(watched(20), unwatched(10)).watched).toBe(true);
  });

  test("an unwatched at the same instant loses: ties go to watched", () => {
    expect(fold(watched(10), unwatched(10)).watched).toBe(true);
  });

  test("a stale watched flushed after a reset does not re-watch", () => {
    // The phone queued `watched` at 10, failed to flush, I reset at 20, then the old
    // batch finally landed.
    const s = fold(watched(10), unwatched(20), watched(10));
    expect(s.watched).toBe(false);
    expect(s.watchedAt).toBe(20);
  });

  test("a watched newer than the reset re-watches", () => {
    expect(fold(watched(10), unwatched(20), watched(30)).watched).toBe(true);
  });

  test("duplicate watched events report no change", () => {
    const s = fold(watched(10));
    expect(applyEvent(s, watched(10))).toBeNull();
  });

  test("a later watched ratchets watchedAt so an in-between reset cannot win", () => {
    const s = fold(watched(10), watched(50));
    expect(s.watchedAt).toBe(50);
    expect(applyEvent(s, unwatched(30))).toBeNull();
  });

  test("unwatched on a never-watched episode is a no-op, not an error", () => {
    expect(applyEvent(fresh(), unwatched(10))).toBeNull();
  });

  test("progress past the threshold after a reset re-marks it watched", () => {
    const s = fold(watched(10), unwatched(20), progress(95_000, 100_000, 30));
    expect(s.watched).toBe(true);
  });

  test("a stale progress event past the threshold does not re-watch or restore position after a reset", () => {
    // Queued at 15, flushed after I had already reset the episode at 20.
    const s = fold(watched(10), unwatched(20), progress(95_000, 100_000, 15));
    expect(s.watched).toBe(false);
    expect(s.watchedAt).toBe(20);
    expect(s.positionMs).toBe(0);
  });

  test("explicit unwatched resets position so a rewatch can progress from zero", () => {
    const s = fold(progress(95_000, 100_000, 10), unwatched(20), progress(12_000, 100_000, 30));
    expect(s.watched).toBe(false);
    expect(s.positionMs).toBe(12_000);
  });
});

describe("event parsing", () => {
  test("accepts the three event types", () => {
    for (const ev of [progress(1, 2, 3), watched(1), unwatched(1)]) {
      expect(parseSyncEvent(ev).ok).toBe(true);
    }
  });

  test("ignores unknown fields for forward compatibility", () => {
    const parsed = parseSyncEvent({ ...watched(5), somethingNew: true, deviceId: "x" });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(Object.keys(parsed.value).sort()).toEqual(["at", "deviceId", "episodeId", "type"]);
  });

  test("rejects unknown event types rather than dropping them", () => {
    const parsed = parseSyncEvent({ type: "deleted", episodeId: ID, at: 1 });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.detail).toContain("unknown event type");
  });

  test.each([
    ["a bad episode id", { type: "watched", episodeId: "nope", at: 1 }],
    ["an uppercase episode id", { type: "watched", episodeId: ID.toUpperCase(), at: 1 }],
    ["a missing at", { type: "watched", episodeId: ID }],
    ["a negative at", { type: "watched", episodeId: ID, at: -1 }],
    ["a fractional at", { type: "watched", episodeId: ID, at: 1.5 }],
    ["a negative position", { type: "progress", episodeId: ID, at: 1, positionMs: -1, durationMs: 5, deviceId: "d" }],
    ["a missing deviceId on progress", { type: "progress", episodeId: ID, at: 1, positionMs: 1, durationMs: 5 }],
    ["not an object", "progress"],
  ])("rejects %s", (_label, raw) => {
    expect(parseSyncEvent(raw).ok).toBe(false);
  });
});
