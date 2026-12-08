# deploy

Units and recipes for the machines ferry runs on. The **server** is deployed to Vercel;
see [docs/deploy-vercel.md](../docs/deploy-vercel.md). Everything here is either the PC
or the VPS alternative.

| File | Where it goes |
|---|---|
| `ferry-agent-daemon.service` | PC, `~/.config/systemd/user/` — serve + periodic re-scan |
| `ferry-agent-maintain.service` | PC, optional oneshot |
| `ferry-agent-cleanup.{service,timer}` | PC, weekly cleanup |
| `ferry-server.service` | only for the VPS alternative, `/etc/systemd/system/` |
| `tailscale-serve.md` | the `tailscale serve` recipe for the PC |
| `nixos.md` | NixOS specifics, including the Android NDK problem |

## PC

```bash
cd ~/src/ferry && bun install
mkdir -p ~/.config/ferry && cp agent/config.example.json ~/.config/ferry/agent.json
chmod 600 ~/.config/ferry/agent.json        # server token, TMDB key
$EDITOR ~/.config/ferry/agent.json          # library roots, downloads, server URL + token

bun run agent/src/cli.ts status             # sanity check: is the server reachable?
bun run agent/src/cli.ts scan               # push what is already there

cp deploy/ferry-agent-daemon.service ~/.config/systemd/user/
systemctl --user enable --now ferry-agent-daemon
tailscale serve --bg --https 8443 http://127.0.0.1:8788
```

`daemon` replaced the old `ferry-agent-serve` unit: it runs the same tailnet-only file
server plus a re-scan every few hours, because the two were always wanted together and
the scan was always the one forgotten.

On Windows the equivalent is Task Scheduler, *At log on*:

```
bun run C:\src\ferry\agent\src\cli.ts daemon
```

with "Run whether user is logged on or not" **off** — it needs your session's drive
mappings. The torrent client's on-completion hook still points at `maintain`.

## Weekly cleanup

```bash
cp deploy/ferry-agent-cleanup.{service,timer} ~/.config/systemd/user/
systemctl --user enable --now ferry-agent-cleanup.timer
```

It deletes only seasons that are fully watched *according to the server*, fetched fresh
at run time, and deletes nothing at all if the server is unreachable.

## Backups

On Vercel the database is Turso, and the backup story is its point-in-time restore (one
day on the free tier). On the VPS alternative it is one SQLite file; see
[docs/alt-deploy-vps.md](../docs/alt-deploy-vps.md#backups).

Either way the media needs no backup — it is a cache of the catalog, and the rolling
window throws it away on purpose.
