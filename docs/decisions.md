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

## Server

**Bun + Hono + `bun:sqlite`, one file, WAL mode.** As specified. `synchronous = NORMAL`
with WAL: the worst case is losing the last few seconds of progress on a VPS hard-kill,
against a measurable write-rate gain on cheap disks.

**Token list in config, no user model.** Each token maps to a `deviceId` and a role
(`device` or `agent`). Only `agent` may write the catalog, so a compromised phone token
cannot rewrite the library. Rejected: a single shared secret (no way to revoke one
device), and real accounts (there is exactly one user).

**`/health` is unauthenticated.** It is a liveness probe and leaks only a version
string. Everything else requires a token.

**5000 events per push, `413` beyond that.** A month of aggressive offline watching is
well under that; anything above it is a bug or a loop.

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

**Moves are `rename(2)` with a copy+fsync+unlink fallback.** Downloads and library are
often on different filesystems. The fallback verifies the copy's episode ID before
unlinking the source.

**The undo manifest is written before the first move and flushed after each one.** A
crash mid-run still leaves a usable manifest. Rejected: writing it at the end, where a
crash leaves exactly the mess undo exists for.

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

**Seasons are `Season 04`, zero-padded.** Jellyfin and Kodi both accept it, and it sorts
correctly in every file manager.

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

**State is fetched fresh from `GET /state` at run time; an unreachable server deletes
nothing.** As specified, and the failure mode is "deleted nothing", never "deleted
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

**All HTTP goes through one `FerryHttp` interface.** The tsnet proxy is the production
implementation; a direct-LAN one is used during development. Hiding it behind an
interface is what makes the app testable without a tailnet.

## tsnet-android

**A local HTTP proxy, not SOCKS5.** `OkHttp` speaks HTTP proxying natively (`CONNECT`
plus absolute-URI), so the app needs no SOCKS library and the Go side is one
`http.Server` over `tsnet`'s dialer.

**Go API is `Start/Status/Stop` with string-and-error signatures only**, because that is
what `gomobile bind` can export without wrappers.

**Interactive login surfaces the auth URL.** `Start` with an empty auth key returns the
login URL through `Status()`, so the app can open a browser. A tagged auth key plus ACL
snippet is documented as the unattended alternative.

## Repo

**Bun workspaces for the TS parts; Go and Android stay independent.** One `bun install`
at the root, and `shared` is consumed as source — no build step, so the agent and server
always run the same code the tests ran.

**No runtime dependency beyond Hono.** Everything else (CRC32, JSON Schema validation,
NFO writing, config parsing) is a few dozen lines of code that will still build in five
years.

## What this starter does not do yet

Named here rather than left as a surprise:

* **No streaming playback.** The phone plays local files only. Streaming would make
  playback depend on the PC being on, which is the thing the design exists to avoid —
  but it would be reasonable for the case where the PC *is* on.
* **No Android UI tests and no instrumented tests.** The unit tests cover the ID
  vectors, the playback policy and the Room queue; the Compose screens are only
  verified by compiling.
* **The auto-delete-watched setting is manual.** The toggle and `pruneWatched()` exist
  and are wired to a button; nothing schedules it yet.
* **`tsnet` itself is untested here.** The proxy is tested against a local server; the
  tailnet path needs a real tailnet.
* **No notification or foreground service for downloads.** WorkManager will be killed
  by aggressive OEM battery management on some phones.
* **The agent does not watch the downloads folder.** `maintain` is triggered, never
  automatic — deliberately, but it means a forgotten trigger means a messy folder.
* **Episode-level artwork in `local` mode is not rendered**, only season poster/thumb.
* **No multi-user anything**, by design.
