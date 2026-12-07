# ferry — architecture

ferry is a personal, offline-first media system built around one idea:

> **State lives on a tiny always-on VPS. Media lives on a PC that is usually off.**

Everything else follows from that split. Jellyfin couples the two: the catalog, the
playback state and the files all live in the same process on the same machine, so when
the media host is off there is no resume position, no watched state and no sync.

## The rolling window

The workflow ferry is designed for:

1. Torrent 2–3 seasons onto the PC.
2. `ferry-agent maintain` classifies, renames and files them into the library, writes
   NFOs and artwork, and registers the episodes with the server.
3. The phone downloads episodes from the agent while the PC is on.
4. The phone plays them **offline**, syncing progress and watched flags to the server
   whenever it has any network at all.
5. `ferry-agent cleanup` deletes seasons that are *fully watched according to the server*.
6. Torrent the next seasons. Repeat.

## Components

| Component | Runs on | Owns | Never does |
|---|---|---|---|
| `server` | always-on VPS | catalog rows, playback progress, watched flags, change feed | touch media, transcode, stream |
| `agent` | the PC (Windows + NixOS) | the media library on disk, file serving, maintenance, cleanup | store playback state |
| `android` | the phone | local downloads, playback, offline event queue | depend on the PC being on |
| `tsnet-android` | inside the APK | tailnet membership + a local proxy | anything else |

```mermaid
flowchart LR
  subgraph VPS["VPS — always on"]
    S["server<br/>Bun + Hono<br/>SQLite: catalog + progress + watched"]
  end

  subgraph PC["PC — on only when I use it"]
    A["agent<br/>Bun CLI + file server"]
    L[("media library<br/>+ NFOs + artwork")]
    ST[("state dir<br/>runs/ logs/ scratch/")]
    CC["claude -p<br/>(read-only tools)"]
    FF["ffprobe / ffmpeg<br/>ImageMagick"]
    A --- L
    A --- ST
    A --- CC
    A --- FF
  end

  subgraph Phone["Phone — mostly offline"]
    T["tsnet node<br/>(embedded in APK)"]
    AN["android app<br/>Compose + Room + WorkManager<br/>libmpv player"]
    D[("app-private<br/>downloads")]
    Q[("Room offline<br/>event queue")]
    AN --- D
    AN --- Q
    AN --> T
  end

  AN -. "POST /sync (whenever online)" .-> S
  A -. "catalog register / removed" .-> S
  A -. "GET watched state (cleanup)" .-> S
  T -. "GET /files/:id (Range), /health" .-> A

  classDef off fill:#fff3cd,stroke:#b8860b
  class PC off
```

All three hops run over Tailscale. Nothing is exposed publicly: see
[Networking](#networking).

## Why this split works

* **Resume survives the PC being off.** The phone never asks the PC where it was; it
  asks the server, or its own Room cache.
* **Resume survives file churn.** Episode identity is content-derived
  (see [episode-id.md](./episode-id.md)), so `maintain` can rename and move every file
  in the library without orphaning a single progress row.
* **Deleting media is safe.** Media is a cache of the catalog, not the source of truth.
  `cleanup` deletes bytes; the catalog row stays (flagged `availableOnPc: false`) and so
  does the watched flag.
* **Offline is the normal case, not a degraded mode.** Playback writes to a Room queue
  first and the network second. The server is a merge point, never a dependency.

## Data ownership, precisely

```
catalog row      (id, show, season, episode, title, size, artwork, availableOnPc)
                 written by: agent          read by: phone
progress         (episodeId, positionMs, durationMs, at, deviceId)
                 written by: phone          read by: phone
watched          (episodeId, watched, at)
                 written by: phone          read by: phone + agent (cleanup)
local file       bytes on the PC            read by: agent (serve), phone (download)
local copy       bytes on the phone         read by: the player
```

The agent is the only writer of the catalog; the phone is the only writer of state. No
row has two writers, which is why the merge rules stay small
(see [sync-protocol.md](./sync-protocol.md)).

## Networking

* The VPS and the PC run ordinary Tailscale.
* `server` and `agent` bind to `127.0.0.1` and are published onto the tailnet with
  `tailscale serve` (see [`deploy/`](../deploy)). Neither ever binds a public interface,
  and `tailscale funnel` is never used.
* The phone has **no Tailscale app**. The APK embeds a `tsnet` node
  ([tsnet-android](../tsnet-android)) which joins the tailnet itself and exposes an HTTP
  proxy on `127.0.0.1`. Every HTTP call from the app goes through that proxy.
* Auth inside the tailnet is a single bearer token per device. The tailnet is the outer
  wall; the token stops a stray tailnet device from writing state.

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
                                                             re-scan + register
```

Claude has `Read` and nothing else — no `Write`, no `Bash`, no `Edit`. It cannot move,
delete or create a file even if it decides to. Safety is enforced by the validator in
[`packages/shared/src/plan.ts`](../packages/shared/src/plan.ts), not by a human reading a
plan. See [maintenance.md](./maintenance.md).

## Directory discipline

The agent writes **only** final videos, NFOs and artwork into the library. Everything
else — run logs, rename logs, undo manifests, candidate frames, caches — goes to a state
directory outside the library:

* Linux/NixOS: `~/.local/share/ferry`
* Windows: `%LOCALAPPDATA%\ferry`

This is what makes `undo` and log pruning possible without ever scanning, or writing
into, the media tree.

## Repo map

```
packages/shared/   API types, episode ID, plan schema + validator, test vectors
server/            Bun + Hono + bun:sqlite. State only.
agent/             Bun CLI: scan, serve, maintain, cleanup, undo
agent/claude/      skill + prompt templates for `claude -p`
android/           Kotlin, Compose, Room, WorkManager, libmpv
tsnet-android/     Go + gomobile: tsnet node and local proxy
deploy/            systemd units, `tailscale serve` recipes, NixOS notes
```
