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
systemd.user.services.ferry-agent-serve = {
  description = "ferry agent file server";
  wantedBy = [ "default.target" ];
  after = [ "network-online.target" "tailscaled.service" ];
  environment.FERRY_AGENT_CONFIG = "%h/.config/ferry/agent.json";
  serviceConfig = {
    ExecStart = "${pkgs.bun}/bin/bun run %h/src/ferry/agent/src/cli.ts serve";
    Restart = "always";
    RestartSec = 5;
  };
};
```

## Android SDK, if you build the app on NixOS

The SDK installed through home-manager lives in the read-only Nix store, so
`sdkmanager --install` cannot add an NDK to it, and `gomobile bind` needs one. Two
options:

**Declarative** — include the NDK in the SDK composition:

```nix
# home.nix
let
  sdk = pkgs.androidenv.composeAndroidPackages {
    platformVersions = [ "36" ];
    buildToolsVersions = [ "36.0.0" ];
    includeNDK = true;
  };
in {
  home.packages = [ sdk.androidsdk ];
  home.sessionVariables.ANDROID_HOME = "${sdk.androidsdk}/libexec/android-sdk";
}
```

NDK packages in nixpkgs are unfree, so you need
`nixpkgs.config.allowUnfree = true` (or an allowlist for the NDK specifically).

**Ad hoc** — compose a writable SDK directory that symlinks the read-only parts and adds
an NDK built from nixpkgs:

```bash
NDK=$(NIXPKGS_ALLOW_UNFREE=1 nix build --impure --no-link --print-out-paths \
        nixpkgs#androidenv.androidPkgs.ndk-bundle)/libexec/android-sdk/ndk
SDKW=$HOME/.cache/ferry-android-sdk
mkdir -p "$SDKW/ndk"
for d in platforms build-tools platform-tools cmdline-tools licenses tools; do
  ln -sfn "$HOME/Android/Sdk/$d" "$SDKW/$d"
done
ln -sfn "$NDK"/* "$SDKW/ndk/"
export ANDROID_HOME="$SDKW" ANDROID_SDK_ROOT="$SDKW"
```

That is exactly how the committed `.aar` and APK in this repo were built.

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

Run `serve` on login with Task Scheduler (*At log on*, `bun run …\agent\src\cli.ts serve`,
"Run whether user is logged on or not" **off** — it needs your session's drive mappings).
Point the torrent client's on-completion hook at `maintain`:

```
bun run C:\src\ferry\agent\src\cli.ts maintain --show "%N" --downloads "%D"
```

Filenames are sanitised for NTFS/SMB on both platforms — `:` becomes ` -`, `"` becomes
`'` — so a library filed from NixOS stays valid when Windows mounts it, which is the
reason that rule exists at all.
