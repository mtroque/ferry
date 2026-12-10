# Sync protocol

One endpoint carries all state movement: `POST /sync`. A device pushes its queued events
and its cursor; the server applies the events and returns everything that changed since
that cursor, plus a new cursor. The catalog rides the same feed, so a device that has
been offline for a week makes one call per page to catch up.

Everything here is served by a Vercel Function on the public internet, which is why the
auth section is longer than it used to be and why every response is bounded.

## Auth

Every request except `GET /health` and `POST /enroll/redeem` carries
`Authorization: Bearer <deviceId>.<secret>`.

* The **device id** is the lookup half. It is not a secret, appears in logs, and is one
  indexed row read.
* The **secret** is 32 random bytes, base64url. The server stores only
  `sha256(secret)` and compares in constant time.

sha256 rather than bcrypt or argon2 on purpose: the secret is 256 bits of CSPRNG
output, not a password, so there is no dictionary for a slow hash to defend against —
and a deliberately slow hash on every request to a serverless function is latency spent
for nothing.

### Roles

| Role | May |
|---|---|
| `device` | `POST /sync`, `GET /artwork/:id`, `GET /artwork/stats` |
| `agent` | all of the above, plus the catalog writes, artwork upload, enrollment codes and device management |

Three credentials exist in practice: `pc-agent` (agent), `ferry-phone` and
`ferry-tablet` (device). Revoking one is a single row and leaves the others working.

A revoked device id can never be reused — the row stays — so a credential cannot be
resurrected by re-enrolling under the same name.

Missing, malformed, unknown, revoked and wrong-secret tokens all return the same
`401 {"error":"unauthorized"}`. The distinction is logged, never returned.

### Rate limits

Every authenticated request costs one token from that device's bucket: 120 requests per
minute by default, a fixed window, counted in the database because a serverless function
keeps nothing between invocations. Over the limit is `429` with `retry-after`.

`POST /enroll/redeem` is unauthenticated by necessity, so it is bucketed by client
address instead.

## `GET /health`

```json
{ "ok": true, "service": "ferry-server", "version": "0.2.0", "time": 1765000000000 }
```

Unauthenticated, so it is usable as a plain liveness probe. It deliberately does **not**
name the database or the deploy: that is operator information, and this is the one route
a stranger can reach.

It touches no database, so it answers even before migrations have been run.

## `POST /sync`

Request:

```json
{
  "deviceId": "ferry-phone",
  "cursor": "0",
  "events": [
    { "type": "progress",  "episodeId": "<64 hex>", "positionMs": 913000,
      "durationMs": 1420000, "at": 1765000000000, "deviceId": "ferry-phone" },
    { "type": "watched",   "episodeId": "<64 hex>", "at": 1765000100000 },
    { "type": "unwatched", "episodeId": "<64 hex>", "at": 1765000200000 }
  ]
}
```

* `at` is epoch milliseconds, **client-assigned**. It is the only ordering authority.
* `cursor` is an opaque string (currently a decimal integer). `"0"` means "send me
  everything".
* `events` may be empty — an empty push is how a device polls.
* The whole batch is applied in **one write transaction**. Partial application never
  happens.

Response:

```json
{
  "cursor": "412",
  "serverTime": 1765000300000,
  "hasMore": false,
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
* A client applies changes in order, stores the returned `cursor`, and **calls again
  immediately if `hasMore` is true**.
* The server does not filter out changes the calling device itself caused. Echoing them
  back is how a device confirms its events landed, and applying its own resulting state
  is a no-op.

### Paging

A Vercel function response is capped at 4.5 MB, so a catch-up is capped at
`MAX_CHANGES_PER_SYNC` (500) changes and `hasMore` tells the client to come back. This
needed no new concept: the cursor was already "the last seq you saw".

A superseded change dropped from an earlier page costs nothing, because changes carry
state rather than events — the newer row in a later page is the truth either way.

There is no `GET /catalog` and no `GET /state`. Both were unbounded snapshots, which a
capped response cannot promise, and both duplicated what this feed already does from
cursor `"0"`. One catch-up path, bounded everywhere. The agent drains the same feed.

### Merge rules

State per episode is `(positionMs, durationMs, at, watched, watchedAt)`. `at` is `-1`
until a progress event has been applied — an episode can be marked watched without ever
having had a position — and `watchedAt` is `null` until a watched/unwatched event has.

**Progress** — furthest position wins:

```
if !stored.watched and stored.watchedAt != null and event.at <= stored.watchedAt:
                          ignore   # stale progress from before an explicit unwatched reset
elif stored.at == -1 or event.positionMs > stored.positionMs:
                          position/duration := event, at := max(stored.at, event.at)
else:                     ignore
```

An earlier or equal `positionMs` is ignored regardless of `at`, so a stale device (for
example a tablet left open and locked on an earlier timestamp, then unlocked after
watching further on a phone) can never rewind progress, and duplicate delivery is a no-op
rather than a flap. Explicitly marking an episode `unwatched` resets `positionMs` to `0`
so a rewatch can start cleanly from the beginning.

**Progress implies watched** — if `durationMs > 0` and
`positionMs >= 0.9 * durationMs`, the same transaction also applies a `watched` event
with the same `at`. The threshold constant lives in
[`packages/shared/src/sync.ts`](../packages/shared/src/sync.ts) and is shared by server,
agent and both Android players so they can never disagree about what "watched" means —
which matters more now, because "watched" is also what moves the download window.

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

#### Why the feed is correct under two devices

The cursor is "every change with `seq` greater than this". That is only sound if a
committed higher `seq` implies every lower `seq` has also committed — otherwise a reader
landing between two commits would skip the lower one for ever.

SQLite serialises writers, so that holds. It does **not** hold for a Postgres sequence,
where transaction A can take `seq = 5`, transaction B take `6`, and B commit first. That
is the main reason the database is Turso and not Neon; see
[decisions.md](./decisions.md).

### Offline queue semantics (device side)

* Every playback event is written to the Room queue **before** any network attempt. The
  queue is the source of truth until the server acknowledges it.
* Rows are flushed in insertion order in batches, on: app open, playback end,
  immediately *before* playback starts, a periodic WorkManager job, and any transition
  to a reachable server.
* A batch is deleted from the queue only after a `2xx`. Any other outcome leaves the
  rows in place for the next flush — hence the need for duplicate-safe merge rules.
* The queue is never compacted by dropping superseded progress events. They are cheap,
  and dropping them loses the only record of *when* something was watched if the newest
  event is the one that fails to parse.
* `at` is stamped at enqueue time from the device clock. A device with a badly wrong
  clock can lose a resume position; a device with a slightly wrong clock cannot.

Syncing before playback is what makes "open an episode, resume from the newest position
either device recorded" true. It is best-effort: if it fails, the local row is still the
best answer available, and the merge rules mean a later flush cannot overwrite a newer
position with an older one.

## Catalog endpoints (agent only)

### `POST /catalog/episodes`

```json
{ "episodes": [
  { "id": "<64 hex>", "show": "One Piece", "season": 12, "episode": 3,
    "title": "Post-Enies Lobby 03", "sizeBytes": 1374389534, "durationMs": 1420000,
    "relPath": "One Piece/Season 12/One Piece - S12E03 - Post-Enies Lobby 03.mkv",
    "artwork": { "poster": "<64 hex artwork id>", "thumb": "<64 hex artwork id>" },
    "availableOnPc": true }
] }
```

Upsert by `id`. Re-registering an episode whose fields are unchanged emits no change
row. At most 500 episodes per call; the agent chunks a big scan.

`artwork` values are **content hashes**, not paths — see [Artwork](#artwork). A
reference to artwork that has not been uploaded yet is accepted; a device shows a
placeholder until the bytes arrive.

Setting `availableOnPc` is how the agent says the bytes exist on the PC right now; it
says nothing about whether the PC is reachable — that is `GET /health` on the agent.

Response: `{ "upserted": 12, "unchanged": 300 }`.

### `POST /catalog/removed`

```json
{ "episodeIds": ["<64 hex>", "…"] }
```

Marks episodes removed: `availableOnPc := false`, `removedAt := now`. **Progress and
watched state are never deleted.** This is what `ferry-agent cleanup` calls after it
deletes a season, and it is why re-downloading a season later restores a library in
which everything is already correctly marked watched.

## Artwork

Artwork lives on the server so the library is browsable with the PC off. It is
**content-addressed**: the id is `sha256` of the exact JPEG bytes.

That one decision buys three things. A season poster shared by 24 episodes is stored and
transferred once. The agent can ask what is missing and upload only that, so a re-run
that changed nothing transfers nothing. And a device caches by hash for ever, because
bytes under a hash cannot change.

| Endpoint | Role | Purpose |
|---|---|---|
| `PUT /artwork/:id` | agent | Upload raw JPEG bytes. The server rejects them unless they hash to `:id`. |
| `POST /artwork/missing` | agent | `{ "ids": [...] }` → `{ "missing": [...] }`, at most 1000 per call. |
| `GET /artwork/:id` | device | The bytes, `cache-control: private, max-age=31536000, immutable`. |
| `GET /artwork/stats` | device | `{ count, bytes, budgetBytes }`. |

Budgets, from [`packages/shared/src/artwork.ts`](../packages/shared/src/artwork.ts):

| Kind | Size | Target | Hard cap |
|---|---|---|---|
| poster | 600×900 | 120 KB | 256 KB |
| thumb / still | 480×270 | 48 KB | 256 KB |

The agent steps JPEG quality down until it meets the target; anything still over the
hard cap is skipped with a warning rather than uploaded. Reads are authenticated — the
brief allows artwork in the cloud *behind solid auth*, not in public.

## Enrollment

Adding a device is a one-time code, not a copied token.

### `POST /enroll/codes` (agent)

```json
{ "name": "living-room tablet" }
```
→
```json
{ "code": "7K2M9PQR4T", "display": "7K2M9-PQR4T", "expiresAt": 1765000900000, "role": "device" }
```

Ten characters from a Crockford-style alphabet with no `I`, `L`, `O` or `U`, so nothing
is ambiguous on a phone screen. The server stores only `sha256(code)`.

### `POST /enroll/redeem` (unauthenticated)

```json
{ "code": "7k2m9-pqr4t", "deviceId": "ferry-tablet", "name": "tablet" }
```
→ `201`
```json
{ "token": "ferry-tablet.<43 chars>", "device": { "id": "ferry-tablet", "role": "device", … } }
```

The token is returned **exactly once**. Lower case, spaces and dashes are all accepted,
because that is how a code gets typed.

Single-use, 15-minute expiry, and the claim is an
`UPDATE … WHERE redeemed_at IS NULL`, so two devices racing on one code cannot both win.
An unknown code and an already-used code return the identical message, so codes cannot
be probed. A malformed device id is rejected *before* the code is spent, so a typo does
not mean another trip to the PC.

## Devices (agent only)

| Endpoint | Purpose |
|---|---|
| `GET /devices` | List credentials: id, role, last seen, revoked. Never hashes. |
| `POST /devices/:id/revoke` | Revoke one. `404` if already revoked. |

A device cannot revoke its own credential: honouring that would lock the agent out of
the endpoint that manages credentials.

## Limits and error shape

```json
{ "error": "invalid_event", "detail": "progress.positionMs must be a non-negative integer" }
```

| Status | When |
|---|---|
| `400` | malformed body, unknown event type, bad episode/artwork/device id, bad cursor |
| `401` | missing, malformed, unknown, revoked or wrong-secret credential |
| `403` | the credential's role may not perform this action |
| `409` | that device id is already in use |
| `413` | body over 2 MB, >5000 events, >500 episodes, >2000 removals, >1000 artwork ids, artwork over 256 KB |
| `429` | over the rate limit; `retry-after` says when |
| `500` | unexpected — logged with the method and path, never the body, never a stack trace |

Unknown fields on events are ignored rather than rejected, so an older server stays
usable with a newer app. Unknown *event types* are rejected: silently dropping a state
change the client believes landed is worse than a visible failure.

The body is never logged in either direction: it carries credentials on the way in and
state on the way out.
