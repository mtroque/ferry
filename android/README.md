# ferry android

Offline-first player, one APK for phones and tablets.

The catalog, playback state, preferences, and artwork come from your sync server over the
internet, so the full library is always browsable even when your PC is off. Video files
transfer directly from `ferry-agent` over your local network whenever your PC is on.
Playback state writes to a local Room queue before touching the network.

Downloads are automatic: each device keeps a configurable rolling window (default **20
unwatched episodes** per enabled show), recomputed after every sync, and deletes anything
that falls outside that window.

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
storeFile=/path/to/ferry-release.jks
storePassword=...
keyAlias=ferry
keyPassword=...
```

Both that file and the keystore are gitignored and live outside the repo. Without them,
`assembleRelease` produces `app-release-unsigned.apk`.

### Automatic APK upload

Every `assembleDebug` / `assembleRelease` uploads its APK to `gdrive:APKs/ferry/` via
rclone (named `ferry-<version>-<variant>.apk`) using `rclone copyto --checksum` and
deletes older APKs in that folder. Pass `-PskipApkSync` (or `FERRY_SKIP_APK_SYNC=1`) to
skip, or `-PferryApkRemote=<remote:path>` to override the destination.

```bash
./gradlew assembleRelease -PskipApkSync
./gradlew assembleRelease -PferryApkRemote=myremote:APKs/ferry
```

## Toolchain pins and why

| Pin | Reason |
|---|---|
| `compileSdk`/`targetSdk` 36, `minSdk` 26 | 26 is what `dev.jdtech.mpv:libmpv` declares |
| `dev.jdtech.mpv:libmpv:1.0.0` | 1.1.0 requires `compileSdk 37` |
| AGP 8.13.2 / Gradle 8.14.4 | AGP 9.x wants `compileSdk 37` |
| Robolectric pinned to `@Config(sdk = [35])` | Robolectric 4.15 ships Android images up to 35 |

### ABIs

Both variants ship **arm64-v8a** by default. Override for emulators:

```bash
./gradlew assembleDebug -PferryAbis=x86_64
./gradlew assembleDebug -PferryAbis=arm64-v8a,x86_64
```

## Shape

```
data/      Room: episodes (catalog + local state), events (the offline queue),
           downloads, meta (sync cursor); SettingsStore (DataStore)
net/       FerryHttp (direct OkHttp client), ServerApi (sync + artwork + enrollment),
           AgentApi (local-network media host), wire DTOs
media/     EpisodeId — the Kotlin half of docs/episode-id.md
           ArtworkStore — content-hash-keyed disk cache
sync/      SyncRepository (queue + merge + paging + playback prefs), SyncWorker
download/  DownloadWindow, DownloadRepository (resumable, verified),
           DownloadService (foreground), DownloadCheckWorker (periodic)
player/    MpvPlayer (libmpv), PlayerActivity, PlaybackPolicy, TrackPreferenceMatcher
ui/        Compose library + settings + enrollment screens, LibraryViewModel
```

## First run

1. On your PC: `ferry-agent enroll --name "phone"`, which prints a one-time code.
2. In the app: **Enroll this device** — enter your sync server URL, the code, and a
   device id (`ferry-phone`, `ferry-tablet`, etc.).
3. The library fills in from the sync feed, artwork included, even with your PC off.
4. Go to **Settings → Media Host**, tap **Edit**, and enter your PC's local network
   address (e.g. `http://192.168.1.100:8788`).
5. Pull to refresh while on your home network and downloads begin automatically.
