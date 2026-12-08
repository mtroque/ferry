# ferry android

Offline-first player, one APK for the phone and the tablet.

The catalog **and the artwork** come from the server over the ordinary internet, so the
full library draws itself with the PC off. The bytes come from the agent over the
tailnet, only while the PC is on. Playback state goes into a Room queue before it goes
anywhere near the network.

Downloads are automatic: each device keeps the **next 20 unwatched episodes of each
show**, recomputed after every sync, and deletes anything that falls outside that.
There is no per-episode download button, because there is nothing left for it to
decide.

## Build

```bash
export ANDROID_HOME="$HOME/Android/Sdk"
cd android
./gradlew :app:assembleDebug          # -> app/build/outputs/apk/debug/app-debug.apk
./gradlew :app:assembleRelease        # -> app/build/outputs/apk/release/app-release.apk
./gradlew :app:testDebugUnitTest      # window rule, ID vectors, playback policy, queue
./gradlew installDebug                # to a connected device
```

### Signing

Release builds are signed from `android/keystore.properties`, or the matching
`FERRY_KEYSTORE`, `FERRY_KEYSTORE_PASSWORD`, `FERRY_KEY_ALIAS` and `FERRY_KEY_PASSWORD`
environment variables:

```properties
storeFile=/home/you/.config/ferry/ferry-release.jks
storePassword=...
keyAlias=ferry
keyPassword=...
```

Both that file and the keystore are gitignored and live outside the repo. **Back them
up.** Android refuses an update whose signature does not match what is installed, so
losing the key means uninstalling ferry — and losing its downloads and any events its
queue has not flushed yet.

Without them the build still works; `assembleRelease` just produces
`app-release-unsigned.apk`, which cannot be installed.

### Automatic upload

Every `assemble*` uploads its APK to Google Drive via rclone, named with its version:

```
gdrive:APKs/ferry/ferry-0.1.0-debug.apk
gdrive:APKs/ferry/ferry-0.1.0-release.apk
```

It uses `copyto --checksum`, so a rebuild with identical bytes transfers nothing. A
failed upload is a warning, not a build failure — being offline is not a compilation
error. To skip it, or to point it elsewhere:

```bash
./gradlew assembleDebug -PskipApkSync
FERRY_SKIP_APK_SYNC=1 ./gradlew assembleDebug
./gradlew assembleRelease -PferryApkRemote=gdrive:somewhere/else
```

**The tsnet .aar is optional for building.** If `app/libs/tsnetferry.aar` is missing,
Gradle compiles a source stub instead (`src/tsnetStub/`) and sets
`BuildConfig.HAVE_TSNET = false`. Sync, browsing, artwork and playback of existing
local copies all still work, because none of them go through the tailnet; only
downloads are unavailable. To get the real thing:

```bash
cd ../tsnet-android && make tools && make aar
```

That writes `android/app/libs/tsnetferry.aar`, which is **not committed** (tens of
megabytes of native code per architecture).

## Toolchain pins and why

| Pin | Reason |
|---|---|
| `compileSdk`/`targetSdk` 36, `minSdk` 26 | 26 is what `dev.jdtech.mpv:libmpv` declares |
| `dev.jdtech.mpv:libmpv:1.0.0` | 1.1.0 requires `compileSdk 37`, which is not in the public SDK repo yet. 1.0.0 is the newest version that builds against 36, and its API was read off the published `.aar` with `javap` rather than recalled. |
| AGP 8.13.2 / Gradle 8.14.4 | AGP 9.x moves to built-in Kotlin and wants `compileSdk 37` |
| Robolectric pinned to `@Config(sdk = [35])` | Robolectric 4.15 ships Android images up to 35; the pin keeps the queue tests about Room rather than platform versions |
| No window-size-class library | The adaptive layout turns on one number (600dp). `BoxWithConstraints` measures the pane actually being drawn into, which is more correct when the layout is nested, and needs no dependency. |

### ABIs

Both variants ship **arm64-v8a only**, which is every Android device worth installing
this on. libmpv plus `libgojni.so` are ~55 MB per architecture and only one slice can
ever run, so four ABIs cost ~145 MB against 65 MB for one.

The case this breaks is an emulator, so it is a flag rather than a code edit:

```bash
./gradlew assembleDebug -PferryAbis=x86_64
./gradlew assembleDebug -PferryAbis=arm64-v8a,x86_64
```

## Shape

```
data/      Room: episodes (catalog + local state), events (the offline queue),
           downloads, meta (sync cursor); SettingsStore (DataStore)
net/       FerryHttp (the one network seam, routing per host),
           ServerApi (SyncTransport + artwork + enrollment), AgentApi, wire DTOs
media/     EpisodeId — the Kotlin half of docs/episode-id.md
           ArtworkStore — content-hash-keyed disk cache
sync/      SyncRepository (queue + merge + paging), SyncWorker (WorkManager)
download/  DownloadWindow (the rule), DownloadRepository (resumable, verified),
           DownloadService (foreground), DownloadCheckWorker (periodic)
player/    MpvPlayer (libmpv), PlayerActivity, PlaybackPolicy
ui/        Compose library + settings + enrollment screens, LibraryViewModel
```

`FerryHttp` routes **per host**: agent traffic through the embedded tsnet proxy,
everything else straight out. There is no "use tsnet" toggle, because with state in the
cloud and video on the tailnet a single global switch can only ever be right for one of
them. tsnet is started only when something needs the PC and stopped afterwards.

`DownloadWindow` is a hand-mirror of `packages/shared/src/window.ts`, and
`DownloadWindowTest` asserts the same cases as `window.test.ts` — if those two ever
disagree, the phone and the tablet are silently holding different episodes.

`PlaybackPolicy` holds the three numbers that matter (save every 10 s, resume 3 s early,
watched at 90%) so they can be unit-tested without a player, and its watched threshold
is asserted equal to the sync layer's.

## Layout

One APK, two layouts, chosen from the available width:

* **< 600dp** — a single scrolling list of shows, seasons and episodes.
* **≥ 600dp** — a list-detail pane: shows on the left, the selected show's seasons and
  episodes on the right, with a poster header and a "Continue" button.

The player pins no orientation; it letterboxes to the surface, so portrait, landscape
and a tablet's window are just different surface sizes.

## First run

1. On the PC: `ferry-agent enroll --name "phone"`, which prints a one-time code.
2. In the app: **Enroll this device** — server URL, the code, and the device id
   (`ferry-phone` or `ferry-tablet`). The app gets its own credential and names its
   tsnet node to match. No token is ever typed in.
3. The library fills in from the sync feed, artwork and all, with the PC off.
4. Settings → **Agent URL** (the PC's tailnet address). Tap **Downloads** with the PC on
   and the window starts filling in a foreground service; after that the periodic check
   handles it.
5. Play. Position saves every ~10 s and on pause/background/exit, resumes 3 s early, and
   marks watched at 90% — all of it queued locally first. Opening an episode syncs
   first, so it resumes from the newest position either device recorded.
