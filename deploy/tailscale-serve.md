# Publishing on the tailnet

Both services bind `127.0.0.1` and are published with `tailscale serve`. Nothing is
exposed publicly: **never** `tailscale funnel` these.

## VPS — the state server

```bash
# serve https://ferry-vps.<tailnet>.ts.net/ -> 127.0.0.1:8787
sudo tailscale serve --bg --https 443 http://127.0.0.1:8787

sudo tailscale serve status
```

The phone's server URL is then `https://ferry-vps.<tailnet>.ts.net`.

Plain HTTP over the tailnet works too (`http://ferry-vps:8787` with the server bound to
the tailnet IP), but `tailscale serve` gives you a real certificate for free, and the
phone's HTTP client does not have to care that it is on a private network.

## PC — the file server

```bash
tailscale serve --bg --https 8443 http://127.0.0.1:8788
tailscale serve status
```

Agent URL for the phone: `https://ferry-pc.<tailnet>.ts.net:8443`.

Port 8443 rather than 443 so the PC can serve something else on 443 later. Downloads are
tens of gigabytes; `tailscale serve` streams them fine, and ferry's Range support means
an interrupted transfer resumes rather than restarting.

## Removing a serve

```bash
sudo tailscale serve --https 443 off
tailscale serve --https 8443 off
```

## ACL

See [`../tsnet-android/README.md`](../tsnet-android/README.md) for the tagged-auth-key
ACL snippet. The short version: tag the three nodes and allow only
`tag:ferry-phone → tag:ferry-server:443,8787` and
`tag:ferry-phone → tag:ferry-pc:8443,8788`.

## Checking it from the phone's side

```bash
# from any tailnet device
curl -s https://ferry-vps.<tailnet>.ts.net/health
curl -s https://ferry-pc.<tailnet>.ts.net:8443/health
```

The PC's `/health` is what the app polls to decide whether downloads are available, so
if that curl works and the app disagrees, the problem is the app's agent URL, not the
tailnet.
