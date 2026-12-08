# Publishing on the tailnet

The agent's file server binds `127.0.0.1` and is published with `tailscale serve`.
Video never leaves the tailnet: **never** `tailscale funnel` this.

The state server is not here any more — it is on Vercel, reached over the ordinary
internet and protected by per-device credentials. See
[../docs/deploy-vercel.md](../docs/deploy-vercel.md), or
[../docs/alt-deploy-vps.md](../docs/alt-deploy-vps.md) if you are putting it back on the
tailnet, which has consequences for how the app routes.

## PC — the file server

```bash
tailscale serve --bg --https 8443 http://127.0.0.1:8788
tailscale serve status
```

Agent URL for both devices: `https://ferry-pc.<tailnet>.ts.net:8443`.

Port 8443 rather than 443 so the PC can serve something else on 443 later. A season is
tens of gigabytes and both devices may be pulling at once; `tailscale serve` streams them fine, and ferry's Range support means
an interrupted transfer resumes rather than restarting.

## Removing a serve

```bash
sudo tailscale serve --https 443 off
tailscale serve --https 8443 off
```

## ACL

See [`../tsnet-android/README.md`](../tsnet-android/README.md) for the tagged-auth-key
ACL snippet. The short version: tag the PC and both devices, and allow only
`tag:ferry-device → tag:ferry-pc:8443,8788`. There is no server node to tag — the two
devices reach the server over the internet, not the tailnet, which is what keeps sync
working while the tailnet is down.

## Checking it from a device's side

```bash
# from any tailnet device
curl -s https://ferry-pc.<tailnet>.ts.net:8443/health
```

The PC's `/health` is what each app checks before starting a download run, so if that
curl works and the app disagrees, the problem is the app's agent URL or its tsnet node,
not the tailnet. The server's `/health` is a plain internet request:

```bash
curl -s https://ferry-server.vercel.app/health
```
