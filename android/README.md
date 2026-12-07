# ferry android

Offline-first player. The catalog comes from the server (so it works with the PC off),
the bytes come from the agent (only while the PC is on), and playback state goes into a
Room queue before it goes anywhere near the network.

## Build

```bash
export ANDROID_HOME="$HOME/Android/Sdk"
cd android
./gradlew :app:assembleDebug          # -> app/build/outputs/apk/debug/app-debug.apk
./gradlew :app:testDebugUnitTest      # episode-ID vectors, playback policy, sync queue
./gradlew installDebug                # to a connected device
```

**The tsnet .aar is optional for building.** If `app/libs/tsnetferry.aar` is missing,
Gradle compiles a source stub instead (`src/tsnetStub/`) and sets
`BuildConfig.HAVE_TSNET = false`; the app then works against direct LAN/tailnet
addresses and the tsnet switch in Settings is inert. To get the real thing:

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

A release build should narrow the ABIs — a debug APK carrying four architectures of
libmpv plus `libgojni.so` is ~160 MB:

```kotlin
android.defaultConfig.ndk { abiFilters += listOf("arm64-v8a") }
```

## Shape

```
data/      Room: episodes (catalog + local state), events (the offline queue),
           downloads, meta (sync cursor); SettingsStore (DataStore)
net/       FerryHttp (the one network seam), TsnetHttp / DirectHttp,
           ServerApi (SyncTransport), AgentApi, wire DTOs
media/     EpisodeId — the Kotlin half of docs/episode-id.md
sync/      SyncRepository (queue + merge), SyncWorker (WorkManager)
download/  DownloadRepository (resumable, verified), DownloadWorker
player/    MpvPlayer (libmpv), PlayerActivity, PlaybackPolicy
ui/        Compose library + settings screens, LibraryViewModel
```

`FerryHttp` is an interface so the tsnet proxy can be swapped for direct access during
development without touching a single call site. `PlaybackPolicy` holds the three
numbers that matter (save every 10 s, resume 3 s early, watched at 90%) so they can be
unit-tested without a player, and its watched threshold is asserted equal to the sync
layer's.

## First run

1. Settings → **Server URL** and **Server token** (a `role: "device"` token from the
   server config), and **Agent URL** (the PC).
2. **Load catalog** — one call, works with the PC off.
3. With the PC on, the download buttons light up. Downloads resume with Range requests
   and are verified by re-deriving the episode ID.
4. Play. Position saves every ~10 s and on pause/background/exit, resumes 3 s early, and
   marks watched at 90% — all of it queued locally first.
