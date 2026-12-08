# ferry

A personal, offline-first media system for watching shows in a **rolling window**:
torrent two or three seasons onto the PC, let a phone and a tablet keep themselves
stocked, watch offline, delete what has been watched, torrent the next ones.

Jellyfin does not fit that, for three specific reasons: its offline downloads do not
sync a resume position or a watched flag, the media host is not on 24/7, and the rest of
it is unnecessary. ferry's answer is to split *state* from *media*.

> **State lives in the cloud. Media lives on a PC that is usually off, and moves only
> over the tailnet.**

| Component | Runs on | Owns | Never does |
|---|---|---|---|
| [`server`](server/) | Vercel Function (`hnd1`) + Turso | catalog, progress, watched flags, device credentials, artwork, change feed | touch video, transcode, stream |
| [`agent`](agent/) | the PC (NixOS + Windows) | the media library, video serving, maintenance, cleanup | store playback state |
| [`android`](android/) | phone **and** tablet | local downloads, playback, the offline event queue | depend on the PC being on to browse |
| [`tsnet-android`](tsnet-android/) | inside the APK | tailnet membership and a local proxy | anything else |

```mermaid
flowchart LR
  subgraph Cloud["Vercel hnd1 + Turso — always on"]
    S["server<br/>Hono on Node<br/>catalog · state · artwork · devices"]
  end

  subgraph PC["PC — on only when I use it"]
    A["agent<br/>Bun CLI + file server"]
    L[("media library<br/>+ NFOs + artwork")]
    ST[("state dir<br/>runs/ logs/ scratch/")]
    CC["claude -p<br/>(Read only)"]
    A --- L
    A --- ST
    A --- CC
  end

  subgraph Phone["ferry-phone"]
    TP["tsnet node"]
    AP["android app"]
  end

  subgraph Tablet["ferry-tablet"]
    TT["tsnet node"]
    AT["android app"]
  end

  AP -. "sync + artwork — public internet" .-> S
  AT -. "sync + artwork — public internet" .-> S
  A  -. "catalog + artwork push" .-> S

  TP == "GET /files/:id (Range) — tailnet only" ==> A
  TT == "GET /files/:id (Range) — tailnet only" ==> A

  classDef off fill:#fff3cd,stroke:#b8860b,color:#333
  class PC off
```

Two transports, split by what is moving. **State and artwork** go over the ordinary
internet to a public endpoint, behind one revocable credential per device — this has to
work with the tailnet down, because browsing and syncing are the things that must never
depend on it. **Video** goes over the tailnet and nowhere else: never uploaded, never
cached in the cloud. `tailscale funnel` is never used.

## Why this works

* **Resume survives the PC being off.** A device asks the server, or its own cache.
* **The library is browsable with the PC off.** Catalog and artwork are in the cloud, so
  both devices draw the full library at any time. Only *downloading* needs the PC.
* **Resume survives file churn.** Episode identity is content-derived, so maintenance
  can rename and move every file in the library without orphaning a progress row.
* **Deleting media is safe.** Media is a cache of the catalog. `cleanup` deletes bytes;
  the catalog row and the watched flag stay.
* **Offline is the normal case**, not a degraded mode. Playback writes to a Room queue
  first and the network second.
* **Two devices stay in step without talking to each other.** Everything either device
  knows about the other arrives through the server's change feed.

## The download window

One rule, identical on both devices, with no per-show settings:

> Each device keeps the **next 20 unwatched episodes of each show** downloaded, in show
> order.

Recomputed after every sync, because progress from the other device changes it —
the tablet finishing three episodes slides the phone's window forward by three without
the phone playing anything. Anything held that falls outside the window is deleted
automatically, which covers both a watched episode and an episode in a season the window
has passed. If the target set does not fit, the device downloads in show order as far as
it fits and says so, rather than filling the disk and failing part way.

Transfers run in a foreground service with a notification, resume with Range requests,
and verify every finished file's episode ID.

## Docs

| | |
|---|---|
| [docs/architecture.md](docs/architecture.md) | the state/media split, data ownership, networking, process boundaries |
| [docs/sync-protocol.md](docs/sync-protocol.md) | endpoints, auth, merge rules, paging, artwork, enrollment |
| [docs/deploy-vercel.md](docs/deploy-vercel.md) | Turso, env vars, migrations, credentials, Deployment Protection |
| [docs/alt-deploy-vps.md](docs/alt-deploy-vps.md) | running the server on a VPS instead, and migrating either way |
| [docs/episode-id.md](docs/episode-id.md) | the exact content-hash algorithm and its test vectors |
| [docs/maintenance.md](docs/maintenance.md) | the Claude Code pipeline and the rules its validator enforces |
| [docs/decisions.md](docs/decisions.md) | every choice the brief left open, and the rejected alternative |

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
| ImageMagick 7 + a TrueType font | agent (artwork) |
| [Claude Code](https://claude.com/claude-code) CLI, logged in | agent (`maintain`) |
| Vercel CLI (`npx vercel`) | deploying the server |
| Go ≥ 1.24, gomobile, Android NDK | `tsnet-android` (optional) |
| Android SDK 36, JDK 17 | `android` |

### Monorepo

```bash
git clone https://github.com/mtroque/ferry && cd ferry
bun install          # one install for shared + server + agent
bun test             # 341 TypeScript tests
```

### server

Full walkthrough in [docs/deploy-vercel.md](docs/deploy-vercel.md). The short version:

```bash
# From the repo root: a CLI deploy uploads its working directory, and the function
# needs the whole bun workspace.
npx vercel@latest link --yes --project ferry-server
npx vercel@latest integration add tursocloud/database \
  --non-interactive --name ferry-db --billing-plan starter --meta region=hnd1
npx vercel@latest deploy --prod

# migrations are an explicit step, run from a laptop
npx vercel@latest env pull .env.production.local --environment production --yes
set -a; . ./.env.production.local; set +a
bun run server/scripts/migrate.ts && rm .env.production.local

curl -s https://ferry-server.vercel.app/health
```

To run it locally or on a VPS instead, `bun run --cwd server start` serves the same app
over `FERRY_SQLITE_PATH`; see [docs/alt-deploy-vps.md](docs/alt-deploy-vps.md).

### Credentials

Three devices, three credentials, each revocable on its own. The agent's is provisioned
directly, because minting an enrollment code itself needs an agent credential:

```bash
# with the production environment loaded, as above
bun run server/scripts/provision-device.ts --id pc-agent --role agent
```

Everything after that enrolls — no token is ever typed into a phone:

```bash
ferry-agent enroll --name "phone"     # prints a one-time code, e.g. 7K2M9-PQR4T
```

In the app: **Settings → Enroll this device**. Repeat for the tablet with a fresh code.
`ferry-agent devices` lists them; `ferry-agent devices --revoke ferry-phone` kills one
and leaves the rest working.

### agent (PC)

```bash
cp agent/config.example.json ~/.config/ferry/agent.json
chmod 600 ~/.config/ferry/agent.json     # it holds the server token and the TMDB key
$EDITOR ~/.config/ferry/agent.json

bun run agent/src/cli.ts status
bun run agent/src/cli.ts scan            # push what is already in the library
bun run agent/src/cli.ts daemon          # serve + periodic re-scan; what runs on login
tailscale serve --bg --https 8443 http://127.0.0.1:8788
```

Commands:

```
ferry-agent scan                              walk the library, compute IDs, push catalog + artwork
ferry-agent serve                             video file server (Range, /health), tailnet only
ferry-agent daemon [--rescan-minutes n]       serve + periodic re-scan
ferry-agent maintain --show <name> [--rules]  the Claude Code pipeline
ferry-agent cleanup [--dry-run] [--show]      delete fully watched seasons
ferry-agent undo <run-id>                     reverse one maintenance run
ferry-agent runs [--prune]                    list / prune run logs
ferry-agent status                            config, reachability, index summary
ferry-agent devices [--revoke <id>]           list or revoke device credentials
ferry-agent enroll [--name <label>]           one-time code for a phone or tablet
```

Exit codes: `0` success, `1` unexpected error, `2` a validated abort — nothing changed.

`daemon` is what starts on login — a systemd user unit on NixOS, Task Scheduler on
Windows; see [deploy/](deploy/). It deliberately does not run `maintain`: that command
moves files and has a model in the loop, so it stays explicitly triggered.

Per-show mode comes from a `show.json` in the show's library folder:

```json
{ "source": "local" }
{ "source": "tmdb", "tmdbId": 1399 }
```

### tsnet-android (optional, but the point of the device setup)

```bash
export ANDROID_HOME="$HOME/Android/Sdk"
sdkmanager --install "ndk;29.0.14206865"
cd tsnet-android && make tools && make doctor && make aar
```

Writes `android/app/libs/tsnetferry.aar` (not committed — tens of megabytes of native
code). Each device runs its own node under its own hostname (`ferry-phone`,
`ferry-tablet`), set automatically from the device id at enrollment. See
[tsnet-android/README.md](tsnet-android/README.md) for the interactive-login flow and
the tagged-auth-key ACL snippet. On NixOS the SDK is read-only in the Nix store;
[deploy/nixos.md](deploy/nixos.md) has the way round that.

### android

```bash
cd android
./gradlew :app:assembleDebug
./gradlew :app:testDebugUnitTest
./gradlew installDebug
```

One APK for both devices: under 600dp it is a single scrolling list, at 600dp and over a
list-detail layout. Without the `.aar` the build still works — it compiles a stub and
sets `BuildConfig.HAVE_TSNET = false`, so sync, browsing and playback of existing local
copies all work and only downloads are unavailable.

See [android/README.md](android/README.md) for the toolchain pins and why each one is
pinned.

## Maintenance, without an approval step

`ferry-agent maintain` runs after a torrent finishes. There is no plan for me to approve,
because approval is not what makes it safe:

```
inventory  ──►  claude -p  ──►  validate  ──►  execute  ──►  push
(all I/O)       (judgment)      (hard rules)   (all I/O)     (catalog + artwork)
                                     │
                                     └─ any violation ⇒ abort, change nothing
```

Claude is invoked with `--tools Read` and the run's scratch directory as its working
directory, so it *cannot* move, delete or write a file — only read the inventory and the
candidate frames and return a JSON plan. The plan is then checked against rules that are
code, not prose: no overwrites ever, no re-encoding, nothing outside the library and
downloads roots, no reaching into an existing season, full arc names only
(`Post-Enies Lobby` ≠ `Enies Lobby`), unprobeable and CRC-failing files left alone,
unselected duplicates left in place and reported, gaps or duplicate episode numbers
abort. One retry with the violations appended, then abort.

Logs, `renames.csv`, `undo.json`, `plan.json` and `inventory.json` go to the state
directory — `~/.local/share/ferry` or `%LOCALAPPDATA%\ferry` — never into the media tree.
`ferry-agent undo <run-id>` reverses exactly that run and never overwrites anything.

Details: [docs/maintenance.md](docs/maintenance.md).

## Tests

```bash
bun test                                        # 341 tests: shared, server, agent
cd tsnet-android && go test ./...               # the proxy
cd android && ./gradlew :app:testDebugUnitTest  # 48 tests: window, ID vectors, policy, queue
```

What they actually pin:

* the episode-ID vectors, in both languages, from one committed vector file
* the merge rules, including out-of-order, duplicate and tie cases
* the storage layer, against the same SQL production runs, with no network
* auth and limits: per-device credentials, roles, body and batch caps, rate limiting,
  and **revoking one device while the other two keep working**
* enrollment: single-use codes, expiry, races, and codes that cannot be probed
* artwork sync end to end, including that a 1000×1500 poster really does come out under
  its 120 KB budget and that a season poster shared by 24 episodes uploads once
* the download-window rule, in TypeScript and Kotlin, against the same cases: mid-season,
  the last episode of a season, no next season, the other device advancing progress, and
  low storage
* the plan validator, including `Post-Enies Lobby` vs `Enies Lobby`
* a maintenance run on a temp library of real ffmpeg videos with a stubbed Claude, then
  `undo`, asserting the tree is byte-identical again
* `cleanup` refusing partially watched seasons, and deleting nothing when the server is
  unreachable
* Range handling: 206 slices that reassemble exactly, 416 past the end, 410 after
  `cleanup` deleted a file

## Secrets

Nothing in this repo contains a credential. The server stores only `sha256` of each
device secret and never logs one; the agent's token lives in a gitignored config file;
each device's token lives only in its own DataStore, put there by enrollment rather than
typed. Build output, state directories, `.vercel/`, `.env*` and `*.authkey` are all
gitignored.

## Status

A working system, not a finished product. The known gaps are listed at the end of
[docs/decisions.md](docs/decisions.md).
