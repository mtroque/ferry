# NixOS notes

The PC dual-boots NixOS and Windows, so the agent has to work on both. Nothing in ferry
is NixOS-specific — these are just the bits of config that save an afternoon.

## Packages the agent shells out to

```nix
# configuration.nix (or home.nix)
environment.systemPackages = with pkgs; [
  bun            # runs the server and the agent
  ffmpeg         # ffprobe for the inventory, frame extraction for artwork
  imagemagick    # artwork composition
  fontconfig     # so ImageMagick can find a font at all (see below)
  dejavu_fonts   # something for it to find
];

services.tailscale.enable = true;
```

**The font matters.** ImageMagick on NixOS has no usable default font and fails with
`unable to read font '(null)'`. The agent therefore resolves one through `fc-match` at
render time; if `fontconfig` and at least one TrueType font are not installed, artwork
rendering degrades to a logged warning. To pin a specific font instead:

```jsonc
// ~/.config/ferry/agent.json
{ "fontPath": "/run/current-system/sw/share/X11/fonts/DejaVuSans-Bold.ttf" }
```

## The user service

```nix
systemd.user.services.ferry-agent-daemon = {
  description = "ferry agent (file server + periodic re-scan)";
  wantedBy = [ "default.target" ];
  after = [ "network-online.target" "tailscaled.service" ];
  environment.FERRY_AGENT_CONFIG = "%h/.config/ferry/agent.json";
  serviceConfig = {
    ExecStart = "${pkgs.bun}/bin/bun run %h/src/ferry/agent/src/cli.ts daemon";
    Restart = "always";
    RestartSec = 5;
  };
};
```

## Android SDK, if you build the app on NixOS

The SDK installed through home-manager lives in the read-only Nix store, so
`sdkmanager --install` cannot add an NDK to it, and `gomobile bind` needs one. Compose
the NDK into the SDK instead:

```nix
# home.nix
let
  androidComposition = pkgs.androidenv.composeAndroidPackages {
    platformVersions = [ "36" ];       # compileSdk / targetSdk in app/build.gradle.kts
    buildToolsVersions = [ "36.0.0" ];
    # ndkVersions alone is inert: compose-android-packages.nix only links the
    # NDK when includeNDK is set, and you get an SDK with no ndk/ at all.
    includeNDK = true;
    ndkVersions = [ "29.0.14206865" ];
  };
  sdk = "${androidComposition.androidsdk}/libexec/android-sdk";
in {
  home.packages = [ androidComposition.androidsdk pkgs.jdk21 pkgs.gradle pkgs.gomobile ];
  home.sessionVariables = {
    ANDROID_HOME = sdk;
    ANDROID_SDK_ROOT = sdk;
  };
}
```

Match the versions to `android/app/build.gradle.kts` and
`android/gradle/wrapper/gradle-wrapper.properties` exactly -- that is what keeps Gradle
from trying to download a missing component into a directory it cannot write to.

NDK packages in nixpkgs are unfree, so you need `nixpkgs.config.allowUnfree = true` (or
an allowlist for the NDK specifically) plus `nixpkgs.config.android_sdk.accept_license =
true`.

`pkgs.gomobile` only `--set-default`s `ANDROID_HOME`, so the value above wins; pass
`androidPkgs = androidComposition` to `gomobile.override` if you would rather not build
its default composition as well.

Earlier revisions of this file described an ad-hoc writable SDK at
`~/.cache/ferry-android-sdk` that symlinked the read-only parts and added an NDK built
from `nixpkgs#androidenv.androidPkgs.ndk-bundle`. The committed `.aar` and APK were
originally built that way; it is no longer needed and the directory is gone.

## Windows side of the dual boot

The agent needs `bun`, `ffmpeg`/`ffprobe` and ImageMagick on `PATH`, and a config at
`%APPDATA%\ferry\agent.json` with Windows paths:

```jsonc
{
  "libraryRoots": ["D:/media"],
  "downloadsRoot": "D:/downloads",
  "stateDir": "",                 // defaults to %LOCALAPPDATA%\ferry
  "magickPath": "magick",
  "fontPath": "C:/Windows/Fonts/segoeuib.ttf"
}
```

Run `daemon` on login with Task Scheduler (*At log on*, `bun run …\agent\src\cli.ts daemon`,
"Run whether user is logged on or not" **off** — it needs your session's drive mappings).
Point the torrent client's on-completion hook at `maintain`:

```
bun run C:\src\ferry\agent\src\cli.ts maintain --show "%N" --downloads "%D"
```

Filenames are sanitised for NTFS/SMB on both platforms — `:` becomes ` -`, `"` becomes
`'` — so a library filed from NixOS stays valid when Windows mounts it, which is the
reason that rule exists at all.
