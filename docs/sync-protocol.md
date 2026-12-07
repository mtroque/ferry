# Sync protocol

One endpoint carries all state movement: `POST /sync`. The phone pushes its queued
events and its cursor; the server applies the events and returns everything that changed
since that cursor, plus a new cursor. The catalog rides the same feed, so a phone that
has been offline for a week makes exactly one call to catch up.

## Auth

Every request carries `Authorization: Bearer <token>`. Tokens are listed in the server
config:

```jsonc
{
  "tokens": [
    { "token": "…", "deviceId": "pixel-8",   "role": "device" },
    { "token": "…", "deviceId": "pc-agent",  "role": "agent"  }
  ]
}
```

* `role: "device"` — may call `/sync`, `/catalog` (read), `/state` (read).
* `role: "agent"` — the above plus the catalog writes.

That is the only authentication. The tailnet is the outer wall; the token exists so a
stray tailnet device cannot silently rewrite watched state. Tokens are never logged.
Missing or unknown token → `401`; wrong role → `403`.

## `GET /health`

```json
{ "ok": true, "service": "ferry-server", "version": "0.1.0", "time": 1765000000000 }
```

Unauthenticated, so it is usable as a plain liveness probe.

## `POST /sync`

Request:

```json
{
  "deviceId": "pixel-8",
  "cursor": "0",
  "events": [
    { "type": "progress",  "episodeId": "<64 hex>", "positionMs": 913000,
      "durationMs": 1420000, "at": 1765000000000, "deviceId": "pixel-8" },
    { "type": "watched",   "episodeId": "<64 hex>", "at": 1765000100000 },
    { "type": "unwatched", "episodeId": "<64 hex>", "at": 1765000200000 }
  ]
}
```

* `at` is epoch milliseconds, **client-assigned**. It is the only ordering authority.
* `cursor` is an opaque string (currently a decimal integer). `"0"` means "send me
  everything".
* `events` may be empty — an empty push is how the phone polls.
* The whole call is one SQLite transaction. Partial application never happens.

Response:

```json
{
  "cursor": "412",
  "serverTime": 1765000300000,
  "changes": [
    { "seq": 410, "kind": "catalog",  "episodeId": "…", "episode": { … } },
    { "seq": 411, "kind": "removed",  "episodeId": "…" },
    { "seq": 412, "kind": "state",    "episodeId": "…",
      "state": { "positionMs": 913000, "durationMs": 1420000, "at": 1765000000000,
                 "watched": false, "watchedAt": null } }
  ]
}
```

* `changes` are ordered by `seq` ascending and carry the **resulting state**, not the
  event. Replaying a change is idempotent; order within the response is the only order
  that matters.
* A client applies changes in order, then stores the returned `cursor`.
* The server does not filter out changes the calling device itself caused. Echoing them
  back is how a device confirms its events landed, and applying its own resulting state
  is a no-op.

### Merge rules

State per episode is `(positionMs, durationMs, at, watched, watchedAt)`. `at` is `-1`
until a progress event has been applied — an episode can be marked watched without ever
having had a position — and `watchedAt` is `null` until a watched/unwatched event has.

**Progress** — last-write-wins by `at`:

```
if event.at > stored.at:  position/duration/at := event
else:                     ignore
```

Equal `at` is ignored, which makes duplicate delivery a no-op rather than a flap. An
event older than the stored one is dropped even if it arrives later — out-of-order
delivery from a queue that was flushed twice cannot rewind a resume position.

**Progress implies watched** — if `durationMs > 0` and
`positionMs >= 0.9 * durationMs`, the same transaction also applies a `watched` event
with the same `at`. The threshold constant lives in
[`packages/shared/src/sync.ts`](../packages/shared/src/sync.ts) and is shared by server,
agent and the Android player so the three can never disagree about what "watched" means.

**Watched** — sticky:

```
watched   event: if stored.watched:                    watchedAt := max(watchedAt, at)
                 elif at >= watchedAt:                  watched := true,  watchedAt := at
                 else:                                  ignore
unwatched event: if stored.watched and at > watchedAt:  watched := false, watchedAt := at
                 else:                                  ignore
```

So:

* Once watched, an episode stays watched **unless** an explicit `unwatched` arrives with
  a strictly newer `at`.
* A `watched` event that arrives *older* than a newer `unwatched` is ignored, so a
  late-flushed queue cannot re-watch something I explicitly reset. When the episode is
  already watched, a `watched` event still ratchets `watchedAt` forward, so a later
  `unwatched` must genuinely be newer than the most recent watch.
* Ties go to watched. Two events with the same millisecond is a clock artifact, and the
  conservative outcome is "I already saw it" — the destructive direction is re-watching
  something, not keeping a file one extra cycle.
* `unwatched` on an episode that was never watched is a no-op, not an error.

A change row is appended **only when state actually changes**. Ignored duplicates
produce no `seq`, so a chatty client does not inflate every other client's catch-up.

### Offline queue semantics (phone side)

* Every playback event is written to the Room queue **before** any network attempt. The
  queue is the source of truth until the server acknowledges it.
* Rows are flushed in insertion order in batches, on: app open, playback end, a periodic
  WorkManager job, and any transition to a reachable server.
* A batch is deleted from the queue only after a `2xx`. Any other outcome leaves the
  rows in place for the next flush — hence the need for duplicate-safe merge rules.
* The queue is never compacted by dropping superseded progress events. They are cheap,
  and dropping them loses the only record of *when* something was watched if the newest
  event is the one that fails to parse.
* `at` is stamped at enqueue time from the device clock. A phone with a badly wrong
  clock can lose a resume position; a phone with a slightly wrong clock cannot.

## Catalog endpoints (agent only)

### `POST /catalog/episodes`

```json
{ "episodes": [
  { "id": "<64 hex>", "show": "One Piece", "season": 12, "episode": 3,
    "title": "Post-Enies Lobby 03", "sizeBytes": 1374389534, "durationMs": 1420000,
    "relPath": "One Piece/Season 12/One Piece - S12E03 - Post-Enies Lobby 03.mkv",
    "artwork": { "poster": "One Piece/Season 12/poster.jpg",
                 "thumb":  "One Piece/Season 12/thumb.jpg" },
    "availableOnPc": true }
] }
```

Upsert by `id`. Re-registering an episode whose fields are unchanged emits no change
row. Setting `availableOnPc` is how the agent tells the phone the bytes exist on the PC
right now; it says nothing about whether the PC is reachable — that is `GET /health` on
the agent.

Response: `{ "upserted": 12, "unchanged": 300 }`.

### `POST /catalog/removed`

```json
{ "episodeIds": ["<64 hex>", "…"] }
```

Marks episodes removed: `availableOnPc := false`, `removedAt := now`. **Progress and
watched state are never deleted.** This is what `ferry-agent cleanup` calls after it
deletes a season, and it is why re-downloading a season later restores a library in
which everything is already correctly marked watched.

### `GET /catalog`

Full catalog snapshot, including removed episodes. Used by the agent (to diff before
registering) and by a phone doing a first-run bootstrap.

### `GET /state`

Full state snapshot: every episode with any progress or watched row. `ferry-agent
cleanup` calls this at run time — never a cache — and refuses to delete anything if the
call fails.

## Error shape

```json
{ "error": "invalid_event", "detail": "progress.positionMs must be a non-negative integer" }
```

| Status | When |
|---|---|
| `400` | malformed body, unknown event type, bad episode ID shape |
| `401` | missing/unknown bearer token |
| `403` | token role may not perform this action |
| `413` | more than 5000 events in one push |
| `500` | unexpected — logged with the request id, body never logged |

Unknown fields on events are ignored rather than rejected, so an older server stays
usable with a newer phone. Unknown *event types* are rejected: silently dropping a state
change the client believes landed is worse than a visible failure.
