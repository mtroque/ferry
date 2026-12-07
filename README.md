# ferry

A personal, offline-first media system for watching shows in a **rolling window**:
torrent two or three seasons onto the PC, download them to the phone, watch them
offline, delete what has been watched, torrent the next ones.

Jellyfin does not fit that, for three specific reasons: its offline downloads do not
sync a resume position or a watched flag, the media host is not on 24/7, and the rest of
it is unnecessary. ferry's answer is to split *state* from *media*.

> **State lives on a tiny always-on VPS. Media lives on a PC that is usually off.**

| Component | Runs on | Owns | Never does |
|---|---|---|---|
| [`server`](server/) | always-on VPS | catalog, playback progress, watched flags, change feed | touch media, transcode, stream |
| [`agent`](agent/) | the PC (NixOS + Windows) | the media library, file serving, maintenance, cleanup | store playback state |
| [`android`](android/) | the phone | local downloads, playback, the offline event queue | depend on the PC being on |
| [`tsnet-android`](tsnet-android/) | inside the APK | tailnet membership and a local proxy | anything else |

```mermaid
flowchart LR
  subgraph VPS["VPS — always on"]
    S["server<br/>Bun + Hono<br/>SQLite: catalog + state"]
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

  subgraph Phone["Phone — mostly offline"]
    T["tsnet node<br/>(embedded in the APK)"]
    AN["android app<br/>Compose · Room · WorkManager<br/>libmpv player"]
    D[("app-private<br/>downloads")]
    Q[("Room offline<br/>event queue")]
    AN --- D
    AN --- Q
    AN --> T
  end

  AN -. "POST /sync — whenever online" .-> S
  A -. "register / mark removed" .-> S
  A -. "GET /state — cleanup" .-> S
  T -. "GET /files/:id (Range), /health" .-> A

  classDef off fill:#fff3cd,stroke:#b8860b,color:#333
  class PC off
```

Everything runs on a Tailscale tailnet. The server and agent bind `127.0.0.1` and are
published with `tailscale serve`; nothing is exposed publicly. The phone has **no
Tailscale app** — the APK embeds a `tsnet` node and proxies through it.

## Why this works

* **Resume survives the PC being off.** The phone asks the server, or its own cache.
* **Resume survives file churn.** Episode identity is content-derived, so maintenance
  can rename and move every file in the library without orphaning a progress row.
* **Deleting media is safe.** Media is a cache of the catalog. `cleanup` deletes bytes;
  the catalog row and the watched flag stay.
* **Offline is the normal case**, not a degraded mode. Playback writes to a Room queue
  first and the network second.

## Docs

| | |
|---|---|
| [docs/architecture.md](docs/architecture.md) | the state/media split, data ownership, process boundaries |
| [docs/episode-id.md](docs/episode-id.md) | the exact content-hash algorithm and its test vectors |
| [docs/sync-protocol.md](docs/sync-protocol.md) | endpoints, merge rules, offline queue semantics |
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
| Go ≥ 1.24, gomobile, Android NDK | `tsnet-android` (optional) |
| Android SDK 36, JDK 17 | `android` |

### Monorepo

```bash
git clone https://github.com/mtroque/ferry && cd ferry
bun install          # one install for shared + server + agent
bun test             # 256 TypeScript tests
```

### server (VPS)

```bash
cp server/config.example.json /etc/ferry/server.json
chmod 600 /etc/ferry/server.json
openssl rand -hex 32                     # one token per device; role device | agent
FERRY_SERVER_CONFIG=/etc/ferry/server.json bun run server/src/index.ts
sudo tailscale serve --bg --https 443 http://127.0.0.1:8787
```

Systemd unit and a from-scratch script: [deploy/](deploy/).

### agent (PC)

```bash
cp agent/config.example.json ~/.config/ferry/agent.json
chmod 600 ~/.config/ferry/agent.json     # it holds the server token and the TMDB key
$EDITOR ~/.config/ferry/agent.json

bun run agent/src/cli.ts status
bun run agent/src/cli.ts scan            # register what is already in the library
bun run agent/src/cli.ts serve           # file server for the phone
tailscale serve --bg --https 8443 http://127.0.0.1:8788
```

Commands:

```
ferry-agent scan                              walk the library, compute IDs, register
ferry-agent serve                             file server (Range, artwork, /health)
ferry-agent maintain --show <name> [--rules]  the Claude Code pipeline
ferry-agent cleanup [--dry-run] [--show]      delete fully watched seasons
ferry-agent undo <run-id>                     reverse one maintenance run
ferry-agent runs [--prune]                    list / prune run logs
ferry-agent status                            config, reachability, index summary
```

Exit codes: `0` success, `1` unexpected error, `2` a validated abort — nothing changed.

Per-show mode comes from a `show.json` in the show's library folder:

```json
{ "source": "local" }
{ "source": "tmdb", "tmdbId": 1399 }
```

### tsnet-android (optional, but the point of the phone setup)

```bash
export ANDROID_HOME="$HOME/Android/Sdk"
sdkmanager --install "ndk;29.0.14206865"
cd tsnet-android && make tools && make doctor && make aar
```

Writes `android/app/libs/tsnetferry.aar` (not committed — tens of megabytes of native
code). See [tsnet-android/README.md](tsnet-android/README.md) for the interactive-login
flow and the tagged-auth-key ACL snippet. On NixOS the SDK is read-only in the Nix
store; [deploy/nixos.md](deploy/nixos.md) has the two ways round that.

### android

```bash
cd android
./gradlew :app:assembleDebug
./gradlew :app:testDebugUnitTest
./gradlew installDebug
```

Without the `.aar` the build still works: it compiles a stub, sets
`BuildConfig.HAVE_TSNET = false`, and the app uses direct LAN/tailnet addresses. In the
app: Settings → server URL + token + agent URL → **Load catalog**.

See [android/README.md](android/README.md) for the toolchain pins and why each one is
pinned.

## Maintenance, without an approval step

`ferry-agent maintain` runs after a torrent finishes. There is no plan for me to approve,
because approval is not what makes it safe:

```
inventory  ──►  claude -p  ──►  validate  ──►  execute  ──►  register
(all I/O)       (judgment)      (hard rules)   (all I/O)     (server)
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
bun test                                        # 256 tests: shared, server, agent
cd tsnet-android && go test ./...               # 12 tests: the proxy
cd android && ./gradlew :app:testDebugUnitTest  # 27 tests: ID vectors, policy, queue
```

What they actually pin:

* the episode-ID vectors, in both languages, from one committed vector file
* the merge rules, including out-of-order, duplicate and tie cases
* the plan validator, including `Post-Enies Lobby` vs `Enies Lobby`
* a maintenance run on a temp library of real ffmpeg videos with a stubbed Claude, then
  `undo`, asserting the tree is byte-identical again
* four bad plans (substring, collision, gap, omission) aborting without touching a file
* `cleanup` refusing partially watched seasons, and deleting nothing when the server is
  unreachable
* Range handling: 206 slices that reassemble exactly, 416 past the end, 410 after
  `cleanup` deleted a file

## Secrets

Nothing in this repo contains a credential. Each component ships a
`config.example.json`; the real ones are gitignored along with state directories, build
output and `*.authkey`. The server token and TMDB key live only in those files, and the
phone's tokens live only in its DataStore.

## Status

A working starter, not a finished app. The known gaps are listed at the end of
[docs/decisions.md](docs/decisions.md) and in the repo's issues.
