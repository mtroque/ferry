# Decisions

Where the brief left a detail open, this is what I picked and why. Each entry names the
alternative I rejected, so a future change has something to argue against.

## Identity and state

**ID = `sha256(uint64_le(size) || first 4 MiB || last 4 MiB)`, whole file under 8 MiB.**
As specified. The size prefix is what makes a truncated download a different episode
rather than a colliding one. Rejected: full-file hashing (unusable on a 40 GB season
over a spinning disk), and path-based IDs (defeats the entire point).

**Test-vector files are generated, not committed.** `byte(i) = (i * 2654435761 + 97) mod 256`
is reproducible in TypeScript, Kotlin and Python, so both implementations hash
byte-identical inputs without a 12 MiB blob in git. The *expected IDs* are committed.

**Vector IDs independently verified.** The committed IDs were re-derived with a
standalone Python script (`hashlib` + `struct`) rather than only by the TypeScript that
produced them, so a bug in `episode-id.ts` could not silently define the vectors.

**Cursor is a decimal integer in a string.** The server's change feed is
`INTEGER PRIMARY KEY AUTOINCREMENT`, so the cursor is just the last `seq`. It is typed
as a string on the wire so it can become something else (a hash, a per-device marker)
without a protocol break.

**Changes carry resulting state, not events.** A catch-up response is therefore
idempotent and bounded by the number of changed episodes, not by how chatty a device
was. Rejected: shipping the event log, which would make every client re-implement the
merge rules.

**Change rows are only appended when state actually changes.** Otherwise a phone
re-flushing a stuck queue would inflate every other device's catch-up forever.

**Watched ties go to watched.** `watched` applies on `>=`, `unwatched` on `>`. Two
events in the same millisecond is a clock artifact, and the conservative outcome is
"keep the file one more cycle", not "re-download a season I already finished".

**Progress and watched order independently.** Progress compares against the last
progress `at`; watched compares against `watchedAt`. A stale progress event can still
move a position it is newer than without resurrecting a watched flag that was explicitly
reset. One combined clock would have made the reset unreliable.

**The catalog rides the sync feed.** One endpoint for a phone that has been offline for
a week. Rejected: a separate `/catalog?since=` the phone would have to poll in lockstep.

**`availableOnPc` is about bytes, not reachability.** Whether the PC is *on* is
`GET /health` on the agent, checked live. Mixing the two would mean the catalog lied
every time the PC slept.

**Removal never deletes state.** `POST /catalog/removed` flips `availableOnPc` and
stamps `removedAt`. Re-downloading a season later restores a library where everything is
already correctly watched — which is the whole rolling-window workflow.

## Hosting

**The server runs on Vercel, not a VPS.** As specified. One fewer machine to patch, and
the catalog ends up somewhere both devices reach without either being on a particular
network. What it cost: no persistent disk, a 4.5 MB cap on both request and response,
and a public endpoint. Each of those forced a real change, recorded below.

**Node runtime, not Bun.** Vercel detects Hono and builds it for the Node runtime with
no configuration; Bun is opt-in via `bunVersion` and is the less-travelled path. The
brief said to check rather than assume Bun works, and the answer was that Node is what
Vercel supports best here. Nothing in the server depends on Bun except `standalone.ts`
and the tests.

**One region, and it is `hnd1` (Tokyo) rather than `sin1` (Singapore).** The Hobby plan
allows exactly one function region, and the brief asked for Singapore — but the
constraint that actually matters is that the function and the database be in the *same*
region. A `/sync` costs about a dozen function-to-database round trips, because the merge
rules are read-then-write inside a transaction, while the device-to-function hop is paid
once. Co-located in Tokyo that is well under a tenth of a second; split between Singapore
and Tokyo it is most of a second.

Turso's Vercel Marketplace offers only `iad1`, `cle1`, `pdx1`, `dub1`, `bom1` and
`hnd1`, so Singapore was not available for the database and Tokyo is the closest of
those. Provisioning the database by hand with the Turso CLI in `aws-ap-southeast-1`
would allow `sin1`; that is now the only reason to prefer the CLI over the Marketplace,
and it is written down in docs/deploy-vercel.md.

**Marketplace quirks worth remembering:** the free plan is called `starter`, not `free`,
and without `--meta region=` you silently get `iad1` — the wrong side of the planet.

**The integration's own environment variables are read directly.** It sets
`TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` and keeps owning them, so `storageFromEnv`
accepts those names as well as `FERRY_DB_*`. Copying the values across would work right
up until the integration rotated the token and then fail as an opaque 401 from Turso.

## What deploying actually required

Four things that only a real deploy surfaces. Each is a one-line fix and an afternoon
without the note.

**The deploy runs from the repo root, and the entry lives there.** A CLI deploy uploads
the directory it is run from. From `server/` that left the workspace root behind — no
`bun.lock`, no `packages/shared` — so the remote build fell back to npm and died on
`workspace:*`. Setting a project Root Directory would also work but is dashboard-only,
so the entry is a root `index.ts` and the upload is trimmed by `.vercelignore`.
`server/src/index.ts` is kept as the identical wiring for a `server/`-rooted deploy.

**The entry has to import `hono` itself.** Vercel detects the framework by finding an
entry that imports the package; a transitive import does not count. So the entry
constructs the `Hono` instance and passes it to `createApp`, which makes the import load
bearing — an entry whose only `hono` reference was a decorative unused import is an entry
someone deletes a line from and breaks the deploy.

**Import specifiers end in `.js`, not `.ts`.** Vercel transpiles each file to `.js` in
place and does *not* rewrite specifiers, so `./app.ts` in the source becomes a
non-existent `./app.ts` in the output. Writing `./app.js` while the file is `app.ts` is
the standard TypeScript/ESM convention, and Bun resolves it too, so this costs nothing
and `allowImportingTsExtensions` went away with it.

**`server/src/shared.ts` is the only place that reaches into `packages/shared`.** The
same transpile-in-place behaviour applies to a workspace package's `exports` map, which
is *not* rewritten — a bare `@ferry/shared` specifier ends up pointing at a `src/index.ts`
the build has already turned into `src/index.js`. Pointing the exports map at `.js`
instead just makes the dependency tracer drop the package, because the file does not
exist on disk. One relative import has no such indirection. The alternative was to give
`packages/shared` a build step and publish `dist/`, which would mean the deployed server
runs compiled output while the tests run source — the one property "consumed as source"
exists to protect. `agent/` still imports by name: it is run directly by Bun and never
bundled.

**Plus two schema and module details.** The root `package.json` needs
`"type": "module"`, or the bundled entry loads as CommonJS and every request fails with
`FUNCTION_INVOCATION_FAILED`. And `vercel.json` rejects every key it does not recognise,
including a `"//"` comment, so the reasoning for the region lives in the docs.

**The server has its own `tsconfig.json`, and the root declares both Bun and Node types.**
Vercel typechecks from the project root, and it does not pick up `@types/bun` — so the
root config lists `["bun", "node"]`. `bun-types` is built on the Node types, so the two
coexist. Found by running `vercel build` locally rather than at deploy time.

## Database

**Turso (libSQL), not Neon Postgres.** The comparison, on the four criteria that
mattered:

*Correctness of the change feed.* The sync cursor means "every change with `seq` greater
than this". That is only sound if a committed higher `seq` implies every lower `seq` has
committed too. SQLite serialises writers, so it holds. With a Postgres sequence it does
not: transaction A can take `seq = 5`, B take `6`, and B commit first — a reader landing
between the two commits stores cursor 6 and never sees 5. With three devices syncing
concurrently that is a real lost update, not a theoretical one. It is fixable on
Postgres (serialise the feed through a counter row), but that is hand-rolling what
SQLite already guarantees.

*The local and test story.* Turso is SQLite, so the tests run against `bun:sqlite` on
`:memory:` with no network, no containers and no credentials — executing the *same SQL
statements* production executes, not a translation of them. Neon would have meant PGlite
or Docker, and a second dialect to keep honest.

*Free tier.* Turso: 5 GB, 500M row reads, 10M row writes. Neon: 0.5 GB with compute-hour
limits and autosuspend. ferry's whole dataset including artwork is tens of megabytes, so
neither is binding — but the artwork-in-the-database decision below is only comfortable
on the larger one.

*Latency from Singapore.* A wash: both offer a Singapore region.

The one real point in Neon's favour was that it is provisionable end-to-end through the
Vercel Marketplace with no second login, where Turso needs either a CLI login or a
one-time browser acceptance of its terms. That is a one-off setup cost, and it did not
outweigh a feed that is correct by construction and a test suite that needs no network.

**No ORM or query builder.** Drizzle was considered and rejected. Both drivers are
SQLite, so the SQL needs no translation, no dialect parameterisation and no generation —
an ORM would add a dependency, a schema DSL and a migration toolchain to produce the
statements that are already written. The existing "no runtime dependency beyond Hono"
rule survives with one addition, `@libsql/client`.

**Storage is a driver interface, not a repository abstraction.** `Db` is three methods:
execute, interactive transaction, close. All the ferry logic lives once in `FerryStore`
above it, so there is exactly one implementation of the merge rules and the two drivers
are thin. Rejected: a storage interface at the domain level, which would have meant two
implementations of the interesting code and a test suite that only ever exercised one.

**Interactive transactions, not statement batches.** The merge rules are
read-then-write, so a batch of independent statements would let two devices syncing the
same episode read the same row and one lose. Both drivers take a write lock for the
duration instead. It costs a few round trips, all intra-region, which three devices can
easily afford.

**Reads are batched; writes are not.** Every operation over a set of episodes does one
`IN (…)` query and merges in JavaScript. On a VPS the database was in-process and a
query per episode was free; over HTTP it is not, and a catch-up that was 500 round trips
would have been unusable.

**Migrations are an ordered, idempotent list, run explicitly.** Not on a cold start:
every warm instance would race to alter the schema, and a failure would present as a
dead endpoint instead of a failed command. The standalone entry does run them at
startup, because there it really is one process.

## Security on a public endpoint

**One credential per device, hashed, constant-time.** As specified. A token is
`<deviceId>.<secret>`: the id half is an indexed lookup so verification is one row read
and the id is safe to log, the secret half is 32 CSPRNG bytes. Rejected: a token list in
config (no per-device revocation), and a single shared secret (the thing the brief rules
out).

**sha256, not bcrypt or argon2.** The secret is 256 bits of random, not a password, so
there is no dictionary for a slow hash to defend against — and a deliberately slow hash
on every request to a serverless function is latency bought for nothing.

**Every auth failure returns the same 401.** Missing, malformed, unknown, revoked and
wrong-secret are distinguished in the log and nowhere else.

**A revoked device id can never be reused.** The row stays. Otherwise revoking a stolen
phone and re-enrolling it under the same name would hand the thief's credential back its
identity in the logs.

**A device cannot revoke its own credential.** Honouring it would lock the agent out of
the endpoint that manages credentials.

**Enrollment codes, not hand-made tokens.** The brief allowed either. Enrollment won
because it stayed genuinely small — one table, two endpoints — and because it removes
the step where a 43-character secret is read off a terminal and typed into a phone,
which is the step where secrets end up in clipboards and note apps. Ten characters from
a Crockford-style alphabet with no `I`, `L`, `O` or `U`; single-use, 15-minute expiry;
the claim is an `UPDATE … WHERE redeemed_at IS NULL`, so two devices racing on one code
cannot both win. An unknown code and a used code return the identical message so codes
cannot be probed, and a malformed device id is rejected *before* the code is spent so a
typo does not cost another trip to the PC.

**The first credential is provisioned directly against the database.** Minting an
enrollment code needs an agent credential, so enrollment cannot bootstrap itself. One
script, run once.

**Rate limiting is a fixed window in the database.** A serverless function keeps nothing
between invocations, so the counter has to be stored. A fixed window rather than a
sliding one: one read and one upsert per request, and its worst case — up to twice the
limit across a boundary — is irrelevant for three devices. Unauthenticated enrollment is
bucketed by client address instead.

**`/health` stays unauthenticated but says less.** It is a liveness probe and the one
route a stranger can reach, so it no longer names the storage backend. It also touches
no database, which is what lets it answer before migrations have run.

**Deployment Protection is supported, not required.** Per-device credentials are the
real wall; the bypass header is plumbed through the agent and both apps so the platform
wall can be switched on as a second one.

## The protocol

**The sync feed is paged.** Forced by the 4.5 MB response cap, but it needed no new
concept: the cursor was already "the last seq you saw", so the server caps the page and
adds `hasMore`. Dropping a superseded change from an earlier page costs nothing, because
changes carry resulting state rather than events.

**`GET /catalog` and `GET /state` are gone.** Both were unbounded snapshots, which a
capped response cannot promise, and both duplicated what the paged feed already does
from cursor `"0"`. One catch-up path, bounded everywhere. `cleanup` drains the same feed
the devices do — and still deletes nothing if any page fails, which is why `syncAll` has
no best-effort mode.

## Artwork

**Artwork lives in the database, not Vercel Blob.** The brief said whichever is simpler,
and the database is: no second service, no second credential, no public URLs to think
about, and it is covered by the same per-device auth as everything else. Blob would have
been the answer at a hundred times the volume.

**Content-addressed by sha256 of the compressed bytes.** One decision that pays three
times: a season poster shared by 24 episodes is stored and transferred once; the agent
asks which hashes are missing and uploads only those, so a re-run that changed nothing
transfers nothing; and a device caches by hash for ever, because bytes under a hash
cannot change. The alternative — keying by `show/season/kind` — needs invalidation,
which is the part of image caching that actually goes wrong.

**The server verifies uploads against their own name.** A corrupted transfer cannot be
stored under a good hash.

**Budgets: 600×900 posters at 120 KB, 480×270 thumbs at 48 KB, 256 KB hard cap.** The
agent steps JPEG quality down until it meets the target and skips anything still over
the cap with a warning. These are enforcement, not taste: the request cap is 4.5 MB and
the free tier is 5 GB.

**Derivatives are cached in the state directory under their hash.** A failed upload
retries on the next run without re-encoding, and nothing extra is ever written into the
media tree.

**The agent no longer serves artwork.** Serving it from the PC meant the library looked
empty precisely when the PC was off, which is the case the whole design exists to
handle. Two sources for the same image, and the one that worked depended on whether the
PC happened to be awake.

## Agent

**One JSON config file, `FERRY_AGENT_CONFIG` to override.** Default locations follow the
platform (`~/.config/ferry/agent.json`, `%APPDATA%\ferry\agent.json`). Rejected:
environment-only config — the TMDB key and the token would end up in a shell profile.

**State directory outside the library, always.** Logs, undo manifests and scratch frames
live in `~/.local/share/ferry` / `%LOCALAPPDATA%\ferry`. Nothing but final videos, NFOs
and artwork is ever written into the media tree. This is what makes log pruning and
`undo` possible without walking the library.

**`scan` registers; it never renames.** Renaming is `maintain`'s job and only ever
happens against a validated plan. A scan that fixed names would be a second,
unvalidated code path into the library.

**`onepace next` advances past the highest arc and streamlines `maintain`.** Because
`cleanup` deletes fully watched season folders from disk, treating every missing earlier
arc as "un-downloaded" would re-queue watched seasons. `onepace next` instead finds the
highest-indexed mainline arc present on disk, in qBittorrent, or (best-effort) in the
server catalog, and queues only the immediately following arc into an isolated
`<downloadsRoot>/one-pace/<arcSlug>` staging folder via qBittorrent's Web UI API. By
default it waits for completion in the foreground, removes the finished torrent entries
from qBittorrent (`deleteFiles=false`, avoiding broken "Missing Files" entries once files
are moved), and runs `maintain --show "One Pace"` automatically (`--no-maintain` skips
waiting/filing; `--background` records an explicit pending job in
`<stateDir>/onepace-pending.json` so `ferry-agent daemon` finalizes it once qBittorrent
finishes, without turning the daemon into an unprompted downloads watcher). Downloads are
deduplicated by 40-char infohash, standard cuts are preferred over alternate cuts
(`extended`, `alternate_g8`), and download URLs are stripped before embedding the catalog
in `inventory.json` so `maintain` prompts stay small.

**Moves are `rename(2)` with a copy+fsync+unlink fallback.** Downloads and library are
often on different filesystems. The fallback verifies the copy's episode ID before
unlinking the source.

**The undo manifest is written before the first move and flushed after each one.** A
crash mid-run still leaves a usable manifest. Rejected: writing it at the end, where a
crash leaves exactly the mess undo exists for.

**The device id is derived from the token, not configured separately.** A token's lookup
half *is* the device id, so two places to keep in step would be one too many. A token
that is not `<device-id>.<secret>` is rejected when the config loads, where the error
can name the file, rather than as an opaque 401 later.

**`ferry-agent daemon` replaced "run serve as a service and remember to scan".** The two
commands were always run together and the second was always the one forgotten — a
torrent that finished while the PC was off sat unregistered until I noticed the tablet
could not see it, and the symptom pointed nowhere near the cause. The daemon is
deliberately *not* a maintenance daemon: `maintain` moves files and has a model in the
loop, so it stays explicitly triggered, and the worst a bug in the daemon can do is
register an episode twice.

**A daemon re-scan that fails is a warning, not a crash.** The file server staying up is
the useful half, and the server being briefly unreachable is the normal case this whole
system is designed around.

**Concurrency in `serve` is left to Bun.** Each request opens its own `Bun.file` slice
and streams it, so the phone and the tablet pulling different episodes — or the same one
— share no handle, cursor or lock. The only shared state is the read-only episode index.

## Maintenance

**`claude -p --output-format json --json-schema … --tools Read`.** Verified against the
installed CLI (2.1.223), which supports both `--json-schema` and `--tools`. `--tools Read`
means Claude physically cannot write or run anything, so "Claude should not move files"
is a property of the invocation, not an instruction. Subscription auth, no API key.

**The fenced-JSON fallback is kept anyway.** If `--json-schema` is missing the agent
requires a single fenced ```json block and extracts it. Either way the plan goes through
`validatePlan` — the CLI's own validation is never trusted alone.

**Retry once, with the validation errors appended.** A second failure aborts. Rejected:
retry loops, which turn a systematic misunderstanding into an expensive one.

**Unknown fields in a plan are rejected, not ignored.** The plan vocabulary is the
complete set of actions the executor can take. An unrecognised key is the one thing that
must never be silently dropped.

**A file mentioned in neither `episodes` nor `skipped` aborts the run.** The brief
requires broken and ambiguous files to be *reported*; a file nobody decided about is the
one case where silence is indistinguishable from an oversight. Since the agent retries
once, an omission usually self-corrects.

**Any violation aborts everything.** No partial execution, no "skip the bad entry". A
plan that is wrong about one file is evidence the classification pass was wrong.

**Substring classification is checked against measured filenames.** For each file, the
*longest* known arc/show name occurring in its name is the only acceptable
classification, so `Enies Lobby` is rejected for a `Post-Enies Lobby` file. Comparison
normalises case and separators, so `post.enies.lobby` cannot sneak past.

**`knownNames` comes from existing library folders and season NFOs.** The rule needs to
know that `Post-Enies Lobby` exists as a distinct arc; the library already knows.

**Season folders are `Season NN - <Arc>` in local mode and `Season NN` in tmdb mode.**
Both forms are *read*; the mode decides which is *written*.

The library this runs against already used the arc form — `Season 19 - Enies Lobby` —
and the reader only accepted the bare form, so an entire arc-split show scanned as zero
episodes. The two ways out were to rename a working library or to read what is actually
there; renaming someone's library to suit a regex is the wrong direction, and Jellyfin
and Kodi accept both anyway.

Having read both, writing both follows: `Season 19` through `Season 23` of One Pace
tells you nothing, while the arc name is the only label that matches how the show is
discussed. A TMDB show's season title is usually the literal string "Season 4", so there
the suffix would be noise — hence the split by mode rather than one global choice.

Zero-padded still, because it sorts correctly in every file manager; the reader also
accepts unpadded, since a hand-made library is not always tidy.

**One grammar, in `naming.ts`.** `SEASON_DIR_PATTERN` used to be redefined, more
strictly, in `agent/src/library.ts`. That duplicate was the bug. `scan`, `cleanup`, the
plan validator and the executor now all parse and build season paths through the same
module.

**The mode rule is one function, `seasonDirTitleForMode`.** The validator's collision
check and the executor both call it before building any season path. If they computed
the folder name differently the collision check would be guarding paths the executor
never writes — which is the invariant `naming.ts` exists for, and it now has two forms
to get wrong instead of one.

**The executor uses the plan's `seasonTitle`, never the per-season override.** The
override exists to change NFO *contents*; letting it reach the folder name would let the
executor write a path the validator never checked.

**"Never touch an existing season" is enforced on season *numbers*, not folder names.**
`listSeasons` parses both forms into a set of integers, so an arc-named season is
protected exactly as a bare one is. That is the real guard, and it matters more now:
with two forms coexisting, a stale bare-form file is *not* a path collision for a local
run, so the number check is what stops a refile. There is a test asserting exactly that,
rather than leaving it as a surprise.

**Local-mode seasons must continue from the highest existing season, contiguously.** As
specified. The validator enforces the numbering rather than trusting the plan.

**Episode numbers must be contiguous but need not start at 1.** One Pace arcs are
numbered from 01 per arc, but a run that files episodes 11–13 of an ongoing arc is
legitimate; a *gap* is not.

**The One Pace season description is enforced verbatim**
(`One Pace edit of the <arc> arc.`). Other local shows only need a non-empty
description — the exact One Pace string would be wrong for them.

**Artwork: ffmpeg extracts, ImageMagick composes, one layout module.** ImageMagick is
already a dependency on both platforms and does text layout properly. Long titles wrap,
then scale down, so `Post-Enies Lobby` fits. Rejected: a JS image library (worse text
metrics, another native build to get working on Windows).

**Candidate frames at 25/40/55/70%**, as specified, written to scratch as PNG so
ImageMagick composition is lossless until the final JPEG.

## Cleanup

**State is fetched fresh at run time by draining the change feed; an unreachable server
deletes nothing.** As specified, and the failure mode is "deleted nothing", never "deleted
something optimistically".

**A season folder is deleted only when every episode in it is watched** — judged on the
*server's* catalog for that season, so an episode that exists on disk but was never
registered blocks the delete rather than being ignored.

**Stray files in a show root are reported, never deleted.** Remaining seasons are never
renumbered.

**Run logs are pruned to the last `keepRuns` (default 30).** They live in the state
directory, so pruning never touches the library.

## Android

**libmpv via `dev.jdtech.mpv:libmpv:1.1.0`** — the binding Findroid maintains, on Maven
Central, last published 2026-11-15, `minSdk 26`, with `arm64-v8a`, `armeabi-v7a`, `x86`
and `x86_64` native libs. I downloaded the AAR and read the actual class signatures
(`MPVLib.create(context)`, `attachSurface`, `command`, `observeProperty`,
`addObserver`), so the Kotlin in this repo is written against the real API rather than a
remembered one. Rejected: `is.xyz.mpv` (mpv-android is an app, not a published library),
building libmpv from source (an NDK cross-compile toolchain for a starter repo), and
ExoPlayer (the brief rules it out — styled ASS subtitles).

**Downloads go to app-private storage.** No `MANAGE_EXTERNAL_STORAGE`, no scoped-storage
permission dance, and uninstalling the app reclaims the space.

**Episode ID is verified after every download.** A partial or corrupted Range resume is
otherwise indistinguishable from a good file until playback fails.

**Resume 3 s before the saved position**, save every 10 s and on pause/background/exit,
mark watched at the shared 90% threshold. As specified.

**Direct home-LAN downloads instead of an embedded VPN/overlay.** Earlier revisions
embedded a Go/gomobile overlay node inside the APK so devices could pull video remotely,
which added ~20 MB of native Go code, NDK build friction, extra battery/proxy complexity,
and a second auth step. In practice, rolling downloads happen at home on Wi-Fi while the
PC is on, and cloud sync works from anywhere — so the app now talks directly to the PC
agent over the home LAN (`0.0.0.0:8788`), dropping the Go bridge entirely.

**One rule for the download window, mirrored in Kotlin and tested twice.** The target
set is the next 20 unwatched episodes of each show in show order, recomputed after every
sync. `DownloadWindow.kt` mirrors `window.ts` and `DownloadWindowTest.kt` asserts the
same cases as `window.test.ts`, because a disagreement between the two would mean the
phone and the tablet quietly hold different episodes — the kind of bug that is invisible
until a train journey.

**The window is per show, not global.** 20 episodes of each show rather than 20 across
the library, so starting a second show does not silently evict the first.

**A flat count, not a season-relative rule.** The earlier shape was "all unwatched
episodes remaining in the current season, plus the first 5 of the next". It needed the
concept of a current season, behaved very differently at the start and end of a season
(a 24-episode season meant 24 downloads on Monday and 5 on Sunday), and degraded badly
on shows with uneven seasons. "The next 20" needs no season concept at all, keeps the
device's storage use roughly constant, and crosses season boundaries without a special
case — the boundary is simply not interesting to it.

**Episodes deleted from the PC are skipped by the window, not counted by it.** Those
bytes are gone for good, so counting them would park the window on top of a hole and
stop it ever filling. In practice the two readings coincide: `cleanup` only deletes
fully watched seasons, which are excluded anyway.

**Pruning is the window rule applied, not its own policy.** "Delete anything held that
is not in the target set" covers both cases the brief names — a watched episode, and an
episode in a season the window has moved past — with one rule instead of two that can
disagree. `pruneWatched()` survives as the name of that operation.

**Low storage downloads in show order as far as it fits, and says so.** A later episode
is never taken ahead of an earlier one that did not fit, because that would mean
watching out of order. The shortfall is reported for the *whole* target set, not just
the first episode that missed, so the notice says something actionable.

**Downloads moved from WorkManager to a foreground service.** WorkManager was the wrong
shape: OEM battery management kills background workers, and a season is tens of
gigabytes. WorkManager still decides *whether* to start the service, which is the part
it is good at.

**The manual download flow is gone; "Remove" stayed.** With the window automatic, a
per-episode "download now" button had nothing to do that waiting would not. A per-episode
remove is two lines and is occasionally what you want on a full device, so it stayed —
the window will fetch it again if it is still wanted.

**Opening an episode syncs first, when online.** Otherwise picking up the tablet after
watching on the phone resumes from wherever the tablet last was, and then overwrites the
good position with the older one. It is best-effort: if the sync fails the local row is
still the best answer, and the merge rules mean a later flush cannot rewind anything.

**Adaptive layout from `BoxWithConstraints`, not the window-size-class library.** The
decision is a single threshold on width and the official breakpoint is one number
(600dp); measuring the pane ferry actually draws into is more correct than measuring the
window when the layout is already nested, and it avoids a dependency for arithmetic.

**The player pins no orientation.** It used to be `sensorLandscape`. The surface
letterboxes to its own aspect ratio, so portrait, landscape and a tablet's larger window
are just different surface sizes — and forcing landscape on a tablet in a stand is
actively wrong.

**The artwork cache is hand-rolled.** Keyed by content hash, so an entry can never go
stale: no revalidation, no expiry, no invalidation path. Those are the hard parts of
image caching, and content addressing removes all three. What is left is a file read, a
fetch on miss, and one mutex so twenty rows sharing a poster issue one request — less
code than configuring a library would have been.

**Movies share the catalog table with an explicit `mediaType` (`"series" | "movie"`).**
Adding a separate movies table and sync feed would duplicate progress merge rules,
change-feed paging, artwork hashing, and the download window for zero behavioural gain.
Instead, `media_type` defaults to `'series'` for backwards compatibility, movie roots
(configured via `movieRoots` or a `movies`-named `libraryRoots` entry) index standalone
movies (`show === title`) and franchise collections (`<Franchise>/<Movie>.mkv` or
`<Franchise>/<Movie>/<file>.mkv`, ordered by optional leading `NN - ` prefix then
release year) with per-movie posters falling back to `<Franchise>/poster.jpg`. On
Android, series and movies are separated visually (with `All / Series / Movies` filter
chips and section headers), movie franchises open expanded with a direct Play/Resume
button on every movie rather than a single next-episode button, and playback never
auto-advances into the next movie at credits end. `ferry-agent cleanup` operates on
series seasons only so franchise folders are never deleted or flagged as stray files.

**Movie filing (`ferry-agent maintain --movie`) uses a separate plan schema and validator.**
Rather than loosening the episodic series plan validator (`validatePlan`) to tolerate
seasonless movies, movie maintenance has its own schema (`MOVIE_PLAN_JSON_SCHEMA`) and
deterministic validator (`validateMoviePlan`) in `@ferry/shared`, with the same safety
boundary (`claude -p --tools Read` -> validate -> hash-verified move -> undo manifest).
Matching external subtitles (`.srt`, `.ass`, etc.) move alongside the movie with optional
sanitized tags, and a leftover torrent folder in `downloadsRoot` is removed only after
every video inside it was either filed or explicitly skipped as `sample` or
`duplicate_unselected`. Single-file torrents at `downloadsRoot` and folders containing
unfiled/corrupt/out-of-scope videos are left untouched.

**Background downloads survive Android 12+ foreground-service restrictions.**
`DownloadService` holds a partial `WakeLock` and Wi-Fi lock while transferring so
screen-off LAN downloads do not stall. When `DownloadCheckWorker` wakes in the
background (hourly) and Android 12+ blocks `startForegroundService`, the worker falls
back to running `DownloadRepository.fillWindow` directly inside WorkManager and returns
`Result.retry()` if interrupted, relying on HTTP Range resume to pick up cleanly.

## Release builds

**The release keystore lives outside the repo, at `~/.config/ferry/ferry-release.jks`.**
Credentials come from `android/keystore.properties` or the matching `FERRY_KEYSTORE*`
environment variables; both the keystore and the properties file are gitignored. Losing
the key means Android refuses every future update, because the signature will not match
what is installed - the only way out is uninstalling ferry and losing its downloads and
its unflushed event queue. Committing it would let anyone ship an "update" to my phone.
Rejected: a keystore in the repo (obvious), and `~/.android/debug.keystore` (shared with
every other project, and regenerated without warning).

**Missing signing credentials fall back to an unsigned release rather than failing.**
A fresh clone should be able to run `./gradlew test` without any prebuilt binary artifact.
`assembleDebug` and the tests without being handed a signing key first.
`assembleRelease` then produces `app-release-unsigned.apk`, which Android refuses to
install - obvious rather than silently unsigned. The guard checks every credential *and*
that the keystore file exists, because a half-configured signing block fails deep inside
the packaging task with a far worse message.

**Both v1 and v2 signatures.** v2 is what modern Android verifies; v1 is what some
installers still want at `minSdk 26`.

**One ABI: `arm64-v8a`.** libmpv and `libgojni.so` are ~55 MB *per architecture*, and
only one slice can ever execute on a given device, so four ABIs meant ~145 MB of which
~80 MB was dead weight. Narrowing takes the release APK to 65 MB and the debug one to
68 MB — a 55% cut, not the three quarters a quarter-of-four-ABIs guess suggests: arm64
is the largest slice, and ~10 MB of dex and resources is shared by all of them.

Overridable with `-PferryAbis` rather than hardcoded, because the one case the narrow
build breaks is an emulator, and that should be a flag rather than a code edit:
`-PferryAbis=x86_64`, or `-PferryAbis=arm64-v8a,x86_64` for both. Dropped: armeabi-v7a
(32-bit hardware older than either device) and x86 (32-bit emulators).

**`assemble*` uploads the APK to Drive via `finalizedBy`.** Named with its version -
`ferry-0.1.0-release.apk` - so the folder is a history rather than a single file that
silently changes meaning. Three details that are the whole reason it is usable:

* **`copyto --checksum`.** rclone's default size+mtime comparison would re-upload
  ~145 MB on every rebuild, because a rebuilt APK always has a fresh mtime.
* **`-vv`, to tell a transfer from a skip.** "Unchanged skipping" is a DEBUG line, and
  without it the task reported "uploaded" for a build that transferred nothing - a lie
  that hides a build which produced no new bytes.
* **A failed upload warns; it does not fail the build.** Being offline is not a
  compilation error, and an APK that exists locally is still a usable APK.
  `-PskipApkSync` / `FERRY_SKIP_APK_SYNC=1` opts out while iterating.

**The default WorkManager initialiser is removed from the manifest.** `FerryApp`
implements `Configuration.Provider`, and with `androidx.startup.InitializationProvider`
left in place WorkManager initialises itself first and that Configuration is silently
ignored. `lintVitalRelease` fails the build over it, which is how it was caught - the
debug build had been hiding it, because `lintVital` only runs for release.

## Repo

**Bun workspaces for the TS parts; Android stays independent.** One `bun install`
at the root, and `shared` is consumed as source — no build step, so the agent and server
always run the same code the tests ran.

**No runtime dependency beyond Hono and `@libsql/client`.** Everything else (CRC32, JSON
Schema validation, NFO writing, config parsing, the artwork cache, the download-window
rule) is a few dozen lines of code that will still build in five years. The database
client is the one addition the hosting move required.

**Shared rules live in `packages/shared` and are hand-mirrored into Kotlin.** The
episode ID, the watched threshold and now the download window. Each mirror is pinned by
a test asserting the same cases on both sides — the alternative, generating Kotlin from
TypeScript, is a build step and a code generator to maintain for three small modules.

## What this starter does not do yet

Named here rather than left as a surprise:

* **Offline-first with LAN streaming fallback.** Complete local downloads are always
  preferred, but when the PC media host is reachable on the home LAN, libmpv can also
  stream directly from `GET /files/<episodeId>` (using Range requests + network cache)
  even before a download starts or completes.
* **No Android UI tests and no instrumented tests.** The unit tests cover the ID
  vectors, the playback policy and the Room queue; the Compose screens are only
  verified by compiling.
* **The agent does not watch the downloads folder.** `maintain` is triggered, never
  automatic — deliberately, but it means a forgotten trigger means a messy folder. The
  daemon re-scans the *library*, not downloads.
* **The Turso driver has no automated test.** Every storage test runs against the SQLite
  driver. The libSQL path was verified once by hand against production — BLOB round
  trips, interactive transactions, the merge rules and the feed — but that was a
  throwaway script, not a suite, so a regression in it would not be caught.
* **Download ordering across shows is alphabetical.** With two shows in flight the
  second waits for the first to fill. Fine for one show at a time, arbitrary otherwise.
* **Episode-level artwork in `local` mode is not rendered**, only season poster/thumb.
* **A season renamed between the two forms orphans its sidecars.** Nothing migrates
  `Season 04/poster.jpg` to `Season 04 - Arc/poster.jpg`; `scan` simply reports no
  artwork for the season until it is re-rendered. Renaming by hand is fine - identity is
  content-derived, so progress and watched state survive it.
* **No multi-user anything**, by design.
