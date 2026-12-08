# Running the server on a VPS instead

Production is Vercel ([deploy-vercel.md](./deploy-vercel.md)). This is the alternative,
kept working rather than kept as a memory: the core app is runtime-agnostic —
`createApp(store, config)` touches no platform API — so the same Hono object is served
by a Vercel function, by Bun here, and by the test suite.

Both paths are exercised. Every test in the repo runs against the SQLite driver this
deployment uses, so "the VPS path still works" is a property the suite checks rather
than something to find out later.

## When this is the better choice

* Turso's free tier stops being enough, or you want the database on a disk you own.
* You want state on the tailnet too, so nothing is on the public internet at all. In
  that case the hardening the Vercel deployment needs — rate limits, body caps, per-device
  credentials — is all still there and still active; it just has a second wall in front
  of it.
* Vercel's 4.5 MB response cap is in the way. Note the protocol does not *depend* on
  this deployment lifting it: the feed is paged either way, so clients are identical.

## What differs

| | Vercel | VPS |
|---|---|---|
| Entry | `server/src/index.ts`, default-exports the app | `server/src/standalone.ts`, calls `Bun.serve` |
| Storage | Turso (`FERRY_DB_URL`) | a SQLite file (`FERRY_SQLITE_PATH`) |
| Migrations | explicit step, run from a laptop | run automatically at startup |
| Exposure | public, behind per-device credentials | `127.0.0.1` + `tailscale serve` |

Nothing else changes. The schema, the merge rules, the change feed, the credentials and
the artwork endpoints are the same code.

## Setup

```bash
# 1. bun
curl -fsSL https://bun.sh/install | bash
sudo install -m 755 ~/.bun/bin/bun /usr/local/bin/bun

# 2. the repo and its deps
sudo git clone https://github.com/mtroque/ferry /opt/ferry
cd /opt/ferry && sudo bun install

# 3. a user and a data directory
sudo useradd --system --home /opt/ferry ferry
sudo install -d -o ferry -g ferry /var/lib/ferry

# 4. environment
sudo install -d -m 700 /etc/ferry
sudo tee /etc/ferry/server.env >/dev/null <<'ENV'
FERRY_SQLITE_PATH=/var/lib/ferry/ferry.sqlite
FERRY_HOST=127.0.0.1
FERRY_PORT=8787
ENV
sudo chmod 600 /etc/ferry/server.env

# 5. service + tailnet
sudo cp deploy/ferry-server.service /etc/systemd/system/
sudo systemctl enable --now ferry-server
sudo tailscale serve --bg --https 443 http://127.0.0.1:8787

curl -s http://127.0.0.1:8787/health
```

The unit is in [`deploy/ferry-server.service`](../deploy/ferry-server.service). It runs
`standalone.ts`, which applies any pending migrations at startup and logs what it
applied — safe because there is exactly one process, which is the thing that is not true
on Vercel.

## Credentials

Identical to the hosted deployment, except the script points at the SQLite file:

```bash
sudo -u ferry env FERRY_SQLITE_PATH=/var/lib/ferry/ferry.sqlite \
  bun run /opt/ferry/server/scripts/provision-device.ts --id pc-agent --role agent
```

Then enroll the phone and the tablet with `ferry-agent enroll` exactly as documented in
[deploy-vercel.md](./deploy-vercel.md#5-credentials).

## Publishing on the tailnet

```bash
sudo tailscale serve --bg --https 443 http://127.0.0.1:8787
sudo tailscale serve status
```

The devices' server URL is then `https://ferry-vps.<tailnet>.ts.net`.

**This changes the Android routing.** The app routes per host: agent traffic through the
tsnet proxy, everything else direct. With the server on the tailnet too, its host also
has to go through the proxy — and then sync stops working whenever tsnet is down, which
is the property the Vercel deployment exists to preserve. If you take this route,
either:

* accept that sync needs the tailnet (simplest, and fine if the devices are always
  logged in); or
* expose the server with a real certificate on a public hostname and keep video on the
  tailnet, which is the Vercel arrangement with a different host.

`tailscale funnel` is never used for either the server or the agent.

## Backups

One file matters: the SQLite database. It holds every resume position and watched flag,
and it is the only thing in the system that cannot be rebuilt from the media.

```bash
# safe while the server is running
sudo -u ferry sqlite3 /var/lib/ferry/ferry.sqlite ".backup '/var/lib/ferry/backup.sqlite'"
```

The media needs no backup — it is a cache of the catalog, and the rolling window throws
it away on purpose.

On Turso the equivalent is point-in-time restore, one day on the free tier.

## Migrating between the two

The schema is identical, so this is a data copy.

**Vercel → VPS:**

```bash
turso db shell ferry .dump > ferry.sql
sqlite3 /var/lib/ferry/ferry.sqlite < ferry.sql
```

**VPS → Vercel:**

```bash
turso db shell ferry < <(sqlite3 /var/lib/ferry/ferry.sqlite .dump)
```

Then run the migrator against the destination; it is idempotent and will report
everything already in place.

Device credentials come across with the data, so nothing needs re-enrolling — but the
server URL changes, so update the agent config and both apps.
