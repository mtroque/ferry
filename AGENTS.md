# AGENTS.md

Instructions for AI coding agents (Antigravity, Claude Code, etc.) working in `/home/mtroque/ferry`.

## Project overview

**ferry** is a personal, offline-first media system that splits *state* from *media*:

- **`packages/shared`** (`@ferry/shared`) — shared TypeScript types, content-derived episode ID, naming/sanitization, download-window math, sync merge logic, and maintenance plan validator.
- **`server`** (`@ferry/server`) — Hono HTTP API deployed on Vercel + Turso (libSQL). Owns catalog, watch progress, playback preferences, device credentials, artwork blobs, and the change feed. **Never touches or stores video bytes.**
- **`agent`** (`@ferry/agent`, CLI `ferry-agent`) — Bun CLI + LAN HTTP file server (`0.0.0.0:8788`) running on the user's PC. Owns library scanning, serving video over home LAN, `cleanup`, and `maintain`.
- **`android`** — Kotlin + Jetpack Compose app (phone & tablet) with Room, WorkManager, and libmpv (styled ASS subtitles). Talks directly to the cloud server for sync/artwork and directly to the PC agent over home LAN for video downloads.

Read [`docs/architecture.md`](docs/architecture.md), [`docs/decisions.md`](docs/decisions.md), and [`docs/sync-protocol.md`](docs/sync-protocol.md) before making cross-cutting changes.

## Hard invariants

- **Media never goes to cloud storage.** Only catalog metadata, sync state, and small artwork derivatives go to Vercel/Turso.
- **Content-derived episode IDs:** `packages/shared/src/episode-id.ts` and `android/app/src/main/java/dev/ferry/app/media/EpisodeId.kt` must stay byte-for-byte identical, pinned by `packages/shared/testdata/vectors.json`.
- **Maintenance safety boundary:** `ferry-agent maintain` runs `claude -p --tools Read` to produce a JSON plan, then validates it deterministically via `validatePlan` before touching any file. Never weaken validator rules or let `scan` rename files.
- **Season folder grammar:** `local` mode writes `Season NN - <Arc>`; `tmdb` mode writes `Season NN`. All readers (`scan`, `cleanup`, validator) must accept both forms via `@ferry/shared` (`parseSeasonDirName`).
- **One Pace titles:** `maintain` fetches official episode titles (titles only, no plots) from `https://onepace.net/en/watch` via `agent/src/maintain/onepace.ts` and embeds them in `inventory.json` for `local` mode. Keep tests offline (`fetchOnePace: false` or inject a mock `onePaceCatalog`).

## Git & commit workflow

- **Commit as you go** in small, logical commits rather than accumulating large multi-feature diffs across sessions.
- **Always state push status explicitly** at the end of your response if you created local commits that have **not** been pushed to `origin` yet. Do not push to remote unless asked (or clearly confirm before/after if the user requested a push).
- Never commit secrets or local machine files (`.env.local`, `android/keystore.properties`, keystores, `~/.config/ferry/agent.json`).

## Build, test, and deploy commands

### TypeScript (`packages/shared`, `server`, `agent`)
```bash
bun run typecheck
bun run test
```

### Android (`android/`)
```bash
cd android && ./gradlew test
cd android && ./gradlew assembleRelease                   # arm64-v8a (default, for phone/tablet)
cd android && ./gradlew assembleDebug -PferryAbis=x86_64  # x86_64 (for local Android emulator)
```
Release signing uses the local gitignored `android/keystore.properties`.

### Android release APK versioning & Google Drive sync
When finishing user-facing Android changes (or whenever asked to build/release an APK):
1. **Version bump:** Increment the **patch** (last) digit of `versionName` (e.g. `1.2.0` -> `1.2.1`) and increment `versionCode` by 1 in `android/app/build.gradle.kts`, unless the user specifies a minor or major bump. Keep `version` in `package.json`, `packages/shared/package.json`, `server/package.json`, and `agent/package.json` aligned when doing a coordinated release.
2. **Build** the signed release APK:
   ```bash
   cd android && ./gradlew assembleRelease
   ```
   Output: `android/app/build/outputs/apk/release/app-release.apk`.
3. **Sync to Google Drive and clean up old APKs** (always do this on release builds):
   ```bash
   rclone copyto android/app/build/outputs/apk/release/app-release.apk "gdrive:APKs/ferry/ferry-<version>-release.apk"
   # Delete any older APKs in gdrive:APKs/ferry/ so only the new version remains
   rclone lsf gdrive:APKs/ferry/
   rclone deletefile "gdrive:APKs/ferry/<old-apk>.apk"
   ```

### Server (Vercel + Turso)
If `server/src/storage/schema.ts` or server routes change:
- Run migrations against Turso: `bun run --cwd server migrate` (loads env from `.env.local` / shell).
- Deploy to Vercel: `vercel --prod` (only when asked or when shipping server changes).

### Local PC agent
- `ferry-agent` is installed on `PATH` (`/etc/profiles/per-user/mtroque/bin/ferry-agent`) and can also be run via `bun run agent <cmd>`.
- Running daemon: systemd user service `ferry-agent-daemon.service`, listening on port `8788` (home LAN). Inspect logs with `journalctl --user -u ferry-agent-daemon -f`.
- After renaming/moving files in `/srv/media`, run `ferry-agent scan` to re-index and push updated metadata to the server.

## Code style & product conventions

- **Comments explain *why*, not *what*:** Document invariants, tradeoffs, and the failure mode a piece of code prevents (match the style in `agent/src/maintain/*.ts` and `android/app/src/main/java/dev/ferry/app/net/FerryHttp.kt`).
- **Record architecture decisions:** When making non-trivial design or structural choices, append a short entry to [`docs/decisions.md`](docs/decisions.md) explaining what changed and why.
- **UI & UX preferences:**
  - Keep the Android UI clean and formal (avoid noisy debug labels on the home screen; media host status belongs in Settings, and home-screen status banners should only appear during active downloads).
  - Remember playback preferences (speed, audio language, subtitles) silently per series.
  - Default playback toggles: `auto-skip intro = false`, `auto-resume cross-device = false`, `auto-play next episode = true`.

## Local NixOS environment gotchas

- This machine runs **NixOS**. Do not assume non-standard binaries or Python packages exist globally:
  - `python3` does **not** have `PIL`/`Pillow` or `numpy` installed; use `magick` (ImageMagick), `ffmpeg`, or `bun` for image/media inspection or generation.
  - `openssl` may not be on `PATH`.
- `ANDROID_HOME` / `ANDROID_SDK_ROOT` points to a read-only Nix store path (`/nix/store/...-androidsdk/libexec/android-sdk`). `adb`, `avdmanager`, `emulator`, and `/dev/kvm` are available for local emulator testing (`-PferryAbis=x86_64`).
- Avoid embedding raw control characters in shell commands (Claude Code's tool validator rejects them).
- `ferry-agent` with no subcommand prints usage and exits with code `1`; pass `ferry-agent help` or `--help` for exit code `0`.
