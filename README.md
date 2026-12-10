# ferry

Host your own media collection on your PC, download episodes automatically onto your
Android devices over your home network, and sync watch progress and playback settings
through a lightweight cloud service you can host for free — so you can watch seamlessly
offline across your phone and tablet without needing an always-on machine serving the
media itself.

> **Note:** ferry is built around my personal preferences and ways of watching (offline
> rolling downloads, styled ASS subtitles via libmpv, and an episodic anime/TV workflow).
> Feel free to fork it and adjust it to fit your own setup.

## How it works

Traditional self-hosted media servers assume the machine holding your video files is on
24/7, and their offline downloads rarely keep resume positions, watched flags, or track
preferences in sync across devices. **ferry** splits *state* from *media*:

> **State lives in the cloud (free tier). Media lives on your PC — which can stay off
> most of the time — and transfers directly over your local network when you're at home.**

| Component | Runs on | Owns | Never does |
|---|---|---|---|
| [`server`](server/) | Vercel Function + Turso (free tier) | catalog, progress, watched flags, playback preferences, device credentials, artwork, change feed | touch video, transcode, stream |
| [`agent`](agent/) | your PC (Linux / Windows) | the media library, LAN video serving, maintenance, cleanup | store playback state |
| [`android`](android/) | phone **and** tablet | local downloads, libmpv playback, the offline event queue | depend on the PC being on to browse or watch |

```mermaid
flowchart LR
  subgraph Cloud["Vercel + Turso — always on (free tier)"]
    S["server<br/>Hono on Node<br/>catalog · state · prefs · artwork · devices"]
  end

  subgraph PC["PC — on only when you use it"]
    A["agent<br/>Bun CLI + LAN file server"]
    L[("media library<br/>+ NFOs + artwork")]
    ST[("state dir<br/>runs/ logs/ scratch/")]
    A --- L
    A --- ST
  end

  subgraph Devices["Android devices"]
    AP["phone app"]
    AT["tablet app"]
  end

  AP -. "sync + artwork — internet" .-> S
  AT -. "sync + artwork — internet" .-> S
  A  -. "catalog + artwork push" .-> S

  AP == "GET /files/:id (Range) — home LAN" ==> A
  AT == "GET /files/:id (Range) — home LAN" ==> A

  classDef off fill:#fff3cd,stroke:#b8860b,color:#333
  class PC off
```

Two transports, split by what moves. **State, preferences, and artwork** go over the
ordinary internet to a lightweight sync endpoint behind one revocable credential per
device. **Video** moves directly over your local network when your PC is on — never
uploaded, never cached in the cloud.

## Why this works

* **Watch seamlessly with your PC off.** All playback is local via libmpv (with full
  styled ASS subtitle support). Your library, artwork, and resume positions are always
  available even when your PC is powered down.
* **Cross-device sync.** Progress, watched flags, and playback preferences (playback
  speed, audio language, and subtitle selection) sync automatically across your phone and
  tablet through the cloud change feed.
* **Resume survives file churn.** Episode identity is content-derived, so renaming or
  reorganizing files on your PC never orphans watch progress.
* **Deleting media is safe.** Media is treated as a cache of the catalog. `cleanup`
  deletes bytes; catalog rows and watched flags remain intact.
* **Offline is the normal case**, not a degraded mode. Playback writes to a local Room
  queue first and syncs whenever a network is available.

## The download window

Each device automatically keeps a configurable rolling window (default **20 unwatched
episodes** per enabled show, adjustable in Settings) downloaded in show order. Individual
series can also be toggled in or out of auto-sync directly from the library.

The window is recomputed after every sync: finishing three episodes on your tablet slides
your phone's window forward by three automatically. Watched episodes and anything outside
the window are pruned automatically. If the target set does not fit on disk, the device
downloads in show order as far as space allows and reports the shortfall.

Transfers run in a foreground service with a progress notification, resume cleanly with
HTTP Range requests, and verify every completed file against its content-derived episode
ID.

## One Pace support

ferry includes built-in conveniences tailored for watching [One Pace](https://onepace.net)
arc by arc (while still working with any standard TV/anime library):

* **Arc-named seasons (`local` mode).** Seasons are organized as `Season NN - <Arc>`
  (e.g. `Season 24 - Impel Down`) with generated poster/thumb artwork, without needing a
  TMDB entry.
* **Official episode titles during `maintain`.** Older 720p One Pace batch releases carry
  no embedded title metadata; `ferry-agent maintain` automatically fetches official
  episode titles from `https://onepace.net/en/watch` and embeds them in the inventory so
  episodes are named and indexed cleanly.
* **Download and file the next arc automatically.** `ferry-agent onepace next` checks
  the latest mainline arc already on disk, in qBittorrent, or previously watched in the
  server catalog, queues the next arc's torrent(s) into an isolated staging folder via
  qBittorrent's Web UI API, waits for the download to finish, removes the completed
  torrent entry from qBittorrent (keeping the files), and runs `maintain` automatically.
  Pass `--background` to hand waiting and `maintain` off to `ferry-agent daemon`,
  `--no-maintain` to only queue the torrents, `--dry-run` to preview, or `--arc <name>`
  to pick a specific arc or special.

## Docs

| | |
|---|---|
| [docs/architecture.md](docs/architecture.md) | the state/media split, data ownership, networking, process boundaries |
| [docs/sync-protocol.md](docs/sync-protocol.md) | endpoints, auth, merge rules, paging, artwork, enrollment |
| [docs/deploy-vercel.md](docs/deploy-vercel.md) | Turso, env vars, migrations, credentials, Deployment Protection |
| [docs/alt-deploy-vps.md](docs/alt-deploy-vps.md) | running the server on a VPS instead, and migrating either way |
| [docs/episode-id.md](docs/episode-id.md) | the exact content-hash algorithm and its test vectors |
| [docs/maintenance.md](docs/maintenance.md) | the Claude Code pipeline and the rules its validator enforces |
| [docs/decisions.md](docs/decisions.md) | architectural choices and tradeoffs |

## Episode IDs, in one line

```
id = hex(sha256( uint64_le(file_size) || first 4 MiB || last 4 MiB ))   # whole file under 8 MiB
```

Implemented in [TypeScript](packages/shared/src/episode-id.ts) and
[Kotlin](android/app/src/main/java/dev/ferry/app/media/EpisodeId.kt), both pinned by the
same committed [vectors](packages/shared/testdata/vectors.json).

## Setup

### Prerequisites

| Tool | Needed by |
|---|---|
| [Bun](https://bun.sh) ≥ 1.1 | server, agent |
| ffmpeg + ffprobe | agent (inventory, frame extraction) |
| ImageMagick 7 + a TrueType font | agent (artwork, optional) |
| [Claude Code](https://claude.com/claude-code) CLI | agent (`maintain`, optional) |
| Vercel CLI (`npx vercel`) | deploying the sync server |
| Android SDK 36, JDK 17 | `android` |

### Monorepo

```bash
git clone https://github.com/mtroque/ferry && cd ferry
bun install          # one install for shared + server + agent
bun test             # TypeScript tests
```

### server

Full walkthrough in [docs/deploy-vercel.md](docs/deploy-vercel.md). The short version:

```bash
npx vercel@latest link --yes --project ferry-server
npx vercel@latest integration add tursocloud/database \
  --non-interactive --name ferry-db --billing-plan starter
npx vercel@latest deploy --prod

# migrations are an explicit step
npx vercel@latest env pull .env.production.local --environment production --yes
set -a; . ./.env.production.local; set +a
bun run server/scripts/migrate.ts && rm .env.production.local

curl -s https://your-ferry-server.vercel.app/health
```

To run it locally or on a VPS instead, `bun run --cwd server start` serves the same app
over `FERRY_SQLITE_PATH`; see [docs/alt-deploy-vps.md](docs/alt-deploy-vps.md).

### Credentials

Each device gets its own revocable credential. Provision the PC agent's credential first:

```bash
# with the production environment loaded, as above
bun run server/scripts/provision-device.ts --id pc-agent --role agent
```

Enroll phones and tablets with a one-time code — no token is ever typed into a device:

```bash
ferry-agent enroll --name "phone"     # prints a one-time code, e.g. 7K2M9-PQR4T
```

In the Android app, enter your server URL and the code on the enrollment screen. Repeat
for additional devices with fresh codes. `ferry-agent devices` lists enrolled devices;
`ferry-agent devices --revoke <id>` revokes one without affecting the rest.

### agent (PC)

```bash
cp agent/config.example.json ~/.config/ferry/agent.json
chmod 600 ~/.config/ferry/agent.json     # holds the server token and optional TMDB key
$EDITOR ~/.config/ferry/agent.json

bun run agent/src/cli.ts status
bun run agent/src/cli.ts scan            # push what is already in the library
bun run agent/src/cli.ts daemon          # serve on LAN (0.0.0.0:8788) + periodic re-scan
```

Then in the Android app's **Settings → Media Host**, tap **Edit** and enter your PC's
local network address (e.g. `http://192.168.1.100:8788`).

Commands:

```
ferry-agent scan                              walk the library, compute IDs, push catalog + artwork
ferry-agent serve                             local-network video file server (Range, /health)
ferry-agent daemon [--rescan-minutes n]       serve + periodic re-scan
ferry-agent maintain --show <name> [--rules]  optional Claude Code organization pipeline
ferry-agent cleanup [--dry-run] [--show]      delete fully watched seasons
ferry-agent onepace next [--background] [--no-maintain] [--dry-run] [--arc <name>]
                                              download next One Pace arc in qBittorrent and run maintain
ferry-agent undo <run-id>                     reverse one maintenance run
ferry-agent runs [--prune]                    list / prune run logs
ferry-agent status                            config, reachability, index summary
ferry-agent devices [--revoke <id>]           list or revoke device credentials
ferry-agent enroll [--name <label>]           one-time code for a phone or tablet
```

### android

```bash
cd android
./gradlew :app:assembleDebug
./gradlew :app:testDebugUnitTest
./gradlew installDebug
```

One APK for both phones and tablets: under 600dp it uses a single-pane layout with
expandable series cards; at 600dp and over it uses a two-pane list-detail layout.

See [android/README.md](android/README.md) for signing, ABI flags, and toolchain pins.

## Tests

```bash
bun test                                        # shared, server, agent
cd android && ./gradlew :app:testDebugUnitTest  # window, ID vectors, playback policy, sync queue
```

## Secrets

Nothing in this repo contains a credential. The server stores only `sha256` of each
device secret and never logs one; the agent's token lives in a gitignored config file;
each device's token lives only in its own DataStore, put there by enrollment rather than
typed. Build output, state directories, `.vercel/`, `.env*`, and signing keystores are
all gitignored.
