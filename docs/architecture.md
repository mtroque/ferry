# ferry — architecture

ferry is a personal, offline-first media system built around one idea:

> **State lives in the cloud. Media lives on a PC that is usually off, and moves only
> over the home LAN.**

Everything else follows from that split. Jellyfin couples the two: the catalog, the
playback state and the files all live in the same process on the same machine, so when
the media host is off there is no resume position, no watched state and no sync.

The state half used to be a VPS. It is now a Vercel Function plus a hosted SQLite
database, which removed a machine I had to patch — and, more importantly, put the
catalog somewhere two devices can reach without either of them being on the same
network as anything.

## The rolling window

The workflow ferry is designed for:

1. Torrent 2–3 seasons onto the PC.
2. `ferry-agent maintain` classifies, renames and files them into the library, writes
   NFOs and artwork, and pushes the catalog **and small artwork** to the server.
3. Each device keeps **the next 20 unwatched episodes of each show** downloaded,
   automatically, whenever the PC is reachable.
4. The devices play them **offline**, syncing progress and watched flags to the server
   whenever they have any network at all.
5. `ferry-agent cleanup` deletes seasons that are *fully watched according to the
   server*.
6. Torrent the next seasons. Repeat.

## Components

| Component | Runs on | Owns | Never does |
|---|---|---|---|
| `server` | Vercel Function (`hnd1`) + Turso | catalog rows, playback progress, watched flags, device credentials, artwork bytes, change feed | touch video, transcode, stream |
| `agent` | the PC (Windows + NixOS) | the media library on disk, video serving, maintenance, cleanup | store playback state |
| `android` | phone **and** tablet | local downloads, playback, offline event queue | depend on the PC being on to browse |

```mermaid
flowchart LR
  subgraph Cloud["Vercel hnd1 + Turso ap-northeast-1 — always on"]
    S["server<br/>Hono on the Node runtime<br/>catalog · progress · watched<br/>devices · artwork"]
    DB[("libSQL / SQLite")]
    S --- DB
  end

  subgraph PC["PC — on only when I use it"]
    A["agent<br/>Bun CLI + LAN file server"]
    L[("media library<br/>+ NFOs + artwork")]
    ST[("state dir<br/>runs/ logs/ scratch/")]
    CC["claude -p<br/>(read-only tools)"]
    FF["ffprobe / ffmpeg<br/>ImageMagick"]
    A --- L
    A --- ST
    A --- CC
    A --- FF
  end

  subgraph Devices["Android devices"]
    AP["ferry-phone"]
    AT["ferry-tablet"]
  end

  AP -. "POST /sync, GET /artwork — public internet" .-> S
  AT -. "POST /sync, GET /artwork — public internet" .-> S
  A  -. "catalog + artwork push, feed drain" .-> S

  AP == "GET /files/:id (Range) — home LAN" ==> A
  AT == "GET /files/:id (Range) — home LAN" ==> A

  classDef off fill:#fff3cd,stroke:#b8860b
  class PC off
```

Two transports, split by what is moving:

* **State and artwork** go over the ordinary internet to a public endpoint, protected by
  per-device credentials (see [Security](#security-on-a-public-endpoint)). Browsing and
  syncing work from anywhere, even when the PC is off.
* **Video** goes directly over the home LAN and nowhere else. It is never uploaded,
  never cached in the cloud, and never leaves the PC except to a device on the local
  network.

## Why this split works

* **Resume survives the PC being off.** A device never asks the PC where it was; it
  asks the server, or its own Room cache.
* **The library is browsable with the PC off.** Artwork and catalog live on the server,
  so the full library draws itself on both devices at any time. Only *downloading*
  needs the PC.
* **Resume survives file churn.** Episode identity is content-derived
  (see [episode-id.md](./episode-id.md)), so `maintain` can rename and move every file
  in the library without orphaning a single progress row.
* **Deleting media is safe.** Media is a cache of the catalog, not the source of truth.
  `cleanup` deletes bytes; the catalog row stays (flagged `availableOnPc: false`) and so
  does the watched flag.
* **Offline is the normal case, not a degraded mode.** Playback writes to a Room queue
  first and the network second. The server is a merge point, never a dependency.
* **Two devices stay in step without talking to each other.** Everything either device
  knows about the other arrives through the server's change feed.

## Data ownership, precisely

```
catalog row      (id, show, season, episode, title, size, artwork ids, availableOnPc)
                 written by: agent          read by: both devices
artwork blob     (sha256 -> JPEG bytes)
                 written by: agent          read by: both devices
progress         (episodeId, positionMs, durationMs, at, deviceId)
                 written by: either device  read by: both devices
watched          (episodeId, watched, at)
                 written by: either device  read by: both devices + agent (cleanup)
device           (id, role, token hash)     written by: enrollment / provisioning
local file       bytes on the PC            read by: agent (serve), devices (download)
local copy       bytes on a device          read by: that device's player
```

The agent is the only writer of the catalog; only devices write state. No row has two
*kinds* of writer, which is why the merge rules stay small
(see [sync-protocol.md](./sync-protocol.md)). Two devices writing state concurrently is
handled by the merge rules themselves, not by locking.

## The download window

One rule, identical on both devices, with no per-show settings:

> Each device keeps the **next 20 unwatched episodes of each show** downloaded, in show
> order — `(season, episode)` ascending.

* The target set is **recomputed after every sync**, because progress from the other
  device changes it. The tablet finishing three episodes slides the phone's window
  forward by three without the phone playing anything.
* Anything held that is **not** in the target set is deleted automatically. That one
  rule covers both cases: an episode that has been watched, and an episode in a season
  the window has moved past.
* Before fetching, the device checks free space and takes episodes **in show order as
  far as they fit**, showing a clear notice about the shortfall rather than filling the
  disk and failing part way. A later episode is never taken ahead of an earlier one that
  did not fit.
* Downloads run in a **foreground service with a notification**, resume with Range
  requests, and verify every finished file's episode ID.

The rule lives in [`packages/shared/src/window.ts`](../packages/shared/src/window.ts)
and is hand-mirrored in `android/.../download/DownloadWindow.kt`. Both are tested
against the same cases, because a disagreement between them would mean the two devices
quietly hold different episodes.

## Security on a public endpoint

Because the sync server is reachable on the public internet, it stands on its own:

* **One credential per device.** The agent, the phone and the tablet each have their
  own `<deviceId>.<secret>`, with a role. Any one can be revoked without touching the
  others.
* **Only hashes are stored.** The database holds `sha256(secret)`; comparison is
  constant-time. A dump of the devices table does not let anyone authenticate.
* **Enrollment, not token-copying.** The agent prints a one-time code; a device redeems
  it for its own long-lived credential. A plaintext token is never typed into a phone.
* **Everything is bounded.** Body size is capped before parsing, every batch has a
  ceiling, and each device has its own rate-limit bucket.
* **Nothing leaks.** No error path returns a stack trace, and no log line contains a
  secret.
* **Optional Vercel Deployment Protection.** Turning it on adds a platform-level wall in
  front of the application-level one; the agent and both apps send
  `x-vercel-protection-bypass` when configured. See [deploy-vercel.md](./deploy-vercel.md).

Video needs none of this, because it never leaves the home LAN.

## Networking

* `ferry-agent daemon` (or `serve`) binds `0.0.0.0:8788` on the PC's local network.
  It is never exposed to the public internet.
* On Android, **Settings → Media Host** points directly at the PC's LAN address (e.g.
  `http://192.168.1.100:8788`).
* When the PC is off or the device is away from home, `GET /health` times out cleanly
  and the app treats the PC as unreachable — browsing, playback, and cloud sync all
  keep working uninterrupted.

## Process boundaries in maintenance

Maintenance is the one place where a model is in the loop, so the boundary is strict and
mechanical:

```
agent (deterministic)        claude -p (judgment only)        agent (deterministic)
---------------------        -------------------------        ---------------------
walk downloads
ffprobe every file
CRC32 parse + compute
episode IDs
extract candidate frames  ─► reads inventory.json
TMDB context (tmdb mode)     reads frame PNGs (Read only)
                             returns a JSON plan ───────────► validate against schema
                                                             enforce hard rules
                                                             abort on any violation
                                                             else: move / rename
                                                             write NFOs + artwork
                                                             write log + undo manifest
                                                             re-scan + push catalog
                                                             + artwork
```

Claude has `Read` and nothing else — no `Write`, no `Bash`, no `Edit`. It cannot move,
delete or create a file even if it decides to. Safety is enforced by the validator in
[`packages/shared/src/plan.ts`](../packages/shared/src/plan.ts), not by a human reading a
plan. See [maintenance.md](./maintenance.md).

## Directory discipline

The agent writes **only** final videos, NFOs and artwork into the library. Everything
else — run logs, rename logs, undo manifests, candidate frames, caches, compressed
artwork derivatives — goes to a state directory outside the library:

* Linux/NixOS: `~/.local/share/ferry`
* Windows: `%LOCALAPPDATA%\ferry`

This is what makes `undo` and log pruning possible without ever scanning, or writing
into, the media tree.

## Repo map

```
index.ts           the Vercel entry (default-exported app). At the repo root because a
                   CLI deploy uploads its working directory, and the function needs the
                   whole bun workspace. All it does is wire env -> store -> createApp.
packages/shared/   API types, episode ID, plan validator, the download-window rule,
                   artwork budgets, device/token shapes, test vectors
server/            Hono app + storage interface. Turso in production, SQLite in tests.
                   src/shared.ts     the single relative import of packages/shared
                   src/index.ts      the same wiring for a server/-rooted deploy
                   src/standalone.ts the Bun entry, for a VPS or a laptop
agent/             Bun CLI: scan, serve, daemon, maintain, cleanup, undo, devices, enroll
agent/claude/      skill + prompt templates for `claude -p`
android/           Kotlin, Compose, Room, WorkManager, libmpv. One APK, both devices.
deploy/            systemd units and NixOS notes for the PC
docs/              this, the sync protocol, deployment, decisions
```

## Deployment

* **Production:** [deploy-vercel.md](./deploy-vercel.md) — Turso, env vars, migrations,
  enrollment, and Deployment Protection.
* **A VPS instead:** [alt-deploy-vps.md](./alt-deploy-vps.md) — still supported, and
  still tested, because the core app is runtime-agnostic.
