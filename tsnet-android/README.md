# tsnet-android

A Go module that embeds a Tailscale node in the ferry APK and exposes it as a local HTTP
proxy. Neither device has the Tailscale app installed; this is what makes each APK a
tailnet member in its own right, under its own hostname — `ferry-phone`,
`ferry-tablet` — set from the device id at enrollment.

Only **video** goes through here. Sync and artwork go straight out to the server on the
public internet, so browsing and syncing keep working with the node stopped or logged
out. The app routes per host; see `net/FerryHttp.kt`.

```
┌──────────────── APK ────────────────┐
│  Kotlin                             │
│   OkHttp ─┬─proxy─► 127.0.0.1:PORT ─┼─ tailnet ─► agent (the PC) :8788
│           │          (this module)  │             video only
│           │            tsnet.Server │
│           │            state: filesDir/tsnet
│           └─direct ─────────────────┼─ internet ─► server (Vercel)
└─────────────────────────────────────┘             sync + artwork
```

The node is started only when something needs the PC — a download check — and stopped
afterwards, so it costs no battery while you are just browsing.

## API

Three exported functions, strings and errors only, because that is what `gomobile bind`
exports to Kotlin without hand-written wrappers:

```go
func Start(stateDir, hostname, authKey string) (proxyAddr string, err error)
func Status() string      // "starting" | "needs-login: <url>" | "running" | "error: …" | "stopped"
func Stop()
func ProxyAddr() string   // "127.0.0.1:PORT" or ""
func ProxyURL() string    // "http://127.0.0.1:PORT" or ""
```

`Start` returns as soon as the local proxy is listening — it does not wait for the
tailnet to come up. Dials through the proxy block until the node is authenticated, which
is indistinguishable from "the PC is off" to the app, and the app already handles that.

**Why an HTTP proxy and not SOCKS5:** OkHttp speaks HTTP proxying natively (`CONNECT`
for TLS, absolute-URI requests for plain HTTP), so the Kotlin side needs no extra
library and the Go side is one `http.Server` over `tsnet`'s dialer.

## Building the .aar

```bash
export ANDROID_HOME="$HOME/Android/Sdk"          # or ANDROID_SDK_ROOT
sdkmanager --install "ndk;29.0.14206865"         # gomobile needs an NDK

make tools        # go install gomobile; go get -tool gobind
make doctor       # confirm go / gomobile / SDK / NDK are all present
make aar          # -> ../android/app/libs/tsnetferry.aar
```

`make aar` builds `arm64`, `arm` and `amd64` (the last for emulators) with
`-javapkg dev.ferry`, so the generated class is **`dev.ferry.tsnetferry.Tsnetferry`**.
`make aar-arm64` is much faster while iterating.

The `.aar` is **not committed** — it is tens of megabytes of per-architecture native
code — and `.gitignore` excludes it.

## How the Android app consumes it

`android/app/build.gradle.kts` already contains the wiring:

```kotlin
dependencies {
    implementation(files("libs/tsnetferry.aar"))
}
```

and the app starts the node and routes its HTTP client through the proxy in
[`TsnetProxy.kt`](../android/app/src/main/java/dev/ferry/app/net/TsnetProxy.kt):

```kotlin
val addr = Tsnetferry.start(File(context.filesDir, "tsnet").absolutePath, hostname, authKey)
val (host, port) = addr.split(":")
val client = OkHttpClient.Builder()
    .proxy(Proxy(Proxy.Type.HTTP, InetSocketAddress.createUnresolved(host, port.toInt())))
    .build()
```

`FerryHttp` is the interface everything else talks to, so a development build can swap
the proxy for direct LAN access without touching any call site.

## Logging in

### Interactive (first run, no auth key)

Call `Start(stateDir, hostname, "")`. Poll `Status()`; when it returns
`needs-login: https://login.tailscale.com/a/…`, open that URL in a browser. Once the
node is authorised, `Status()` becomes `running`.

The URL is picked out of tsnet's own log output, which is where tsnet reports it.

### Unattended (a tagged auth key)

Mint a **reusable, pre-authorised, tagged** auth key in the Tailscale admin console and
pass it as `authKey`. Tag the node so ACLs can talk about it:

```jsonc
// Tailscale ACL
{
  "tagOwners": {
    // One tag for both the phone and the tablet: they want identical access, and a tag
    // each would be two rules to keep in step for no gain.
    "tag:ferry-device": ["autogroup:admin"],
    "tag:ferry-pc":     ["autogroup:admin"]
  },
  "acls": [
    // The devices may reach the PC's file server and nothing else. There is no server
    // node here: sync and artwork go over the internet, which is what keeps them
    // working while the tailnet is down.
    {
      "action": "accept",
      "src":    ["tag:ferry-device"],
      "dst":    ["tag:ferry-pc:443,8443,8788"]
    },
    // my own devices keep full access
    { "action": "accept", "src": ["autogroup:member"], "dst": ["*:*"] }
  ]
}
```

Both devices can share one reusable tagged auth key, because each node still takes its
own hostname.

A tagged node is not tied to a user's expiry, so the APK does not stop working in 90
days. Auth keys themselves do expire (90 days maximum), so a rotation still has to
happen — the interactive path exists for exactly that moment.

**Never commit an auth key.** `.gitignore` covers `*.authkey` and `ts-authkey*`; pass it
in at runtime (a settings field, or a file the app reads once and deletes).

## Node identity

`Ephemeral` is deliberately `false`: the node keeps its identity and its place in the
device list across app restarts, so ACL rules stay stable. The state lives in
`filesDir/tsnet`, which is app-private and removed when the app is uninstalled —
uninstalling the app therefore orphans the device in the admin console, which is worth
deleting by hand.

## Tests

```bash
go test ./...
```

The proxy is tested with a dial function pointing at a local test server instead of the
tailnet: absolute-URI forwarding, header pass-through, `Range`/206 (resumable downloads
are the whole point), `CONNECT` tunnelling in both directions, a 502 on dial failure, and
the status/login-URL state machine. `tsnet` itself needs a real tailnet and is not
unit-tested here.
