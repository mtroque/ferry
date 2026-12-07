# deploy

| File | Where it goes |
|---|---|
| `ferry-server.service` | VPS, `/etc/systemd/system/` |
| `ferry-agent-serve.service` | PC, `~/.config/systemd/user/` |
| `ferry-agent-maintain.service` | PC, optional oneshot |
| `ferry-agent-cleanup.{service,timer}` | PC, weekly cleanup |
| `tailscale-serve.md` | the `tailscale serve` recipes |
| `nixos.md` | NixOS specifics, including the Android NDK problem |

## VPS, from scratch

```bash
# 1. bun
curl -fsSL https://bun.sh/install | bash
sudo install -m 755 ~/.bun/bin/bun /usr/local/bin/bun

# 2. the repo and its deps
sudo git clone https://github.com/mtroque/ferry /opt/ferry
cd /opt/ferry && sudo bun install

# 3. config — generate real tokens
sudo install -d -m 700 /etc/ferry
openssl rand -hex 32   # one per device
sudo cp server/config.example.json /etc/ferry/server.json
sudo chmod 600 /etc/ferry/server.json
sudoedit /etc/ferry/server.json

# 4. service + tailnet
sudo useradd --system --home /opt/ferry ferry
sudo install -d -o ferry -g ferry /var/lib/ferry
sudo cp deploy/ferry-server.service /etc/systemd/system/
sudo systemctl enable --now ferry-server
sudo tailscale serve --bg --https 443 http://127.0.0.1:8787

curl -s http://127.0.0.1:8787/health
```

## PC

```bash
cd ~/src/ferry && bun install
mkdir -p ~/.config/ferry && cp agent/config.example.json ~/.config/ferry/agent.json
chmod 600 ~/.config/ferry/agent.json
$EDITOR ~/.config/ferry/agent.json        # library roots, downloads, server token, TMDB key

bun run agent/src/cli.ts status            # sanity check
bun run agent/src/cli.ts scan              # register what is already there

cp deploy/ferry-agent-serve.service ~/.config/systemd/user/
systemctl --user enable --now ferry-agent-serve
tailscale serve --bg --https 8443 http://127.0.0.1:8788
```

## Backups

One file matters: the server's SQLite database. It holds every resume position and
watched flag, and it is the only thing in the system that cannot be rebuilt from the
media.

```bash
# safe while the server is running
sudo -u ferry sqlite3 /var/lib/ferry/ferry.sqlite ".backup '/var/lib/ferry/backup.sqlite'"
```

The media needs no backup — it is a cache of the catalog, and the rolling window throws
it away on purpose.
