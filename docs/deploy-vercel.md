# Deploying the server to Vercel

The server is a Hono app deployed as a Vercel Function in `sin1` (Singapore), backed by
a Turso database in `aws-ap-southeast-1` (also Singapore). Both free tier.

Nothing here touches video. Video only ever moves from the PC to a device over the
tailnet; see [architecture.md](./architecture.md).

## Prerequisites

```bash
npx vercel@latest whoami        # must print your username
```

Plus **one** of the two database routes below.

## 1. The database

### Route A — Turso through the Vercel Marketplace (recommended)

Fewer moving parts: Vercel provisions the database and sets the environment variables
itself, so there is no second CLI and no token to copy.

It needs you to accept Turso's terms once, in a browser:

```bash
# Opens the terms page; one click, then it is done for the whole team.
open "https://vercel.com/<team>/~/integrations/accept-terms/tursocloud?source=cli"

cd server
npx vercel@latest integration add tursocloud/database --name ferry-db --billing-plan free
```

Check which variables it set, and what they are called:

```bash
npx vercel@latest env ls production
```

The integration names its own variables. ferry wants `FERRY_DB_URL` and
`FERRY_DB_AUTH_TOKEN`, so map whatever it created onto those:

```bash
npx vercel@latest env add FERRY_DB_URL production          # the libsql:// URL
npx vercel@latest env add FERRY_DB_AUTH_TOKEN production   # the auth token
```

### Route B — the Turso CLI

```bash
curl -sSfL https://get.tur.so/install.sh | bash
turso auth login

# Singapore, so it is next door to the sin1 function.
turso group create --location aws-ap-southeast-1 ferry
turso db create --group ferry ferry

turso db show ferry --url                 # -> libsql://ferry-<org>.aws-ap-southeast-1.turso.io
turso db tokens create ferry              # -> the auth token, shown once
```

Then set them on the project:

```bash
cd server
npx vercel@latest env add FERRY_DB_URL production
npx vercel@latest env add FERRY_DB_AUTH_TOKEN production
```

## 2. Link and deploy

```bash
cd server
npx vercel@latest link --yes --project ferry-server
npx vercel@latest deploy --prod
```

The project root is `server/`, not the repo root. Vercel detects Hono from the
default-exported app in `src/index.ts`, installs the bun workspace from the repo root,
and builds a single Node-runtime function. `server/vercel.json` pins `regions: ["sin1"]`
— the Hobby plan allows exactly one region, which is all this needs.

Check the build before deploying if you are changing anything structural:

```bash
npx vercel@latest build --yes --prod
```

## 3. Migrate

Migrations are an explicit step, run from a laptop against the production database.
Deliberately **not** on a cold start: every warm instance would race to alter the
schema, and a failure would present as a dead endpoint rather than a failed command.

```bash
cd /path/to/ferry
FERRY_DB_URL='libsql://…' FERRY_DB_AUTH_TOKEN='…' bun run server/scripts/migrate.ts
```

Idempotent. Run it as often as you like; it reports what it applied and what was already
in place.

## 4. Check it

```bash
curl -s https://ferry-server.vercel.app/health
# {"ok":true,"service":"ferry-server","version":"0.2.0","time":...}
```

`/health` touches no database, so it answers even before migrations. To check the
database is really wired up, provision the agent credential below and run
`ferry-agent status`.

## 5. Credentials

Three devices, three credentials, each revocable on its own.

### The agent (bootstrap)

The first credential cannot be enrolled, because minting an enrollment code itself needs
an `agent` credential. So it is created directly against the database:

```bash
FERRY_DB_URL='libsql://…' FERRY_DB_AUTH_TOKEN='…' \
  bun run server/scripts/provision-device.ts --id pc-agent --role agent --name "desktop"
```

It prints the token **once**. Put it in the agent config:

```jsonc
// ~/.config/ferry/agent.json
{ "server": { "url": "https://ferry-server.vercel.app", "token": "pc-agent.<secret>" } }
```

```bash
ferry-agent status      # server: … (reachable)
```

### The phone and the tablet

No tokens are typed into a device. On the PC:

```bash
ferry-agent enroll --name "phone"
#   enrollment code:  7K2M9-PQR4T
#   valid for 15 minute(s), single use, role "device".
```

In the app: **Settings → Enroll this device**, enter the server URL and the code, and
confirm the device id (`ferry-phone` or `ferry-tablet`). The app picks up its own
credential and sets its tailnet hostname to match. Repeat for the other device with a
fresh code.

Afterwards:

```bash
ferry-agent devices
# pc-agent         agent   last seen 2026-12-08T…
# ferry-phone      device  last seen 2026-12-08T…
# ferry-tablet     device  last seen never
```

Lost a device:

```bash
ferry-agent devices --revoke ferry-phone
```

That is one row. The tablet and the agent keep working, and the revoked id can never be
reused.

## 6. Optional: Vercel Deployment Protection

Per-device credentials already protect the endpoint. Deployment Protection adds a
platform-level wall in front of it, so unauthenticated traffic never reaches the
function at all.

1. Vercel → Project → **Settings → Deployment Protection**.
2. Set **Vercel Authentication** to **All Deployments**.
3. Under **Protection Bypass for Automation**, generate a secret and copy it.

Then give it to all three clients, which send it as `x-vercel-protection-bypass`:

```jsonc
// agent: ~/.config/ferry/agent.json
{ "server": { "protectionBypass": "<the secret>" } }
```

In each app: **Settings → Vercel protection bypass**. (It is also a field on the
enrollment screen, because enrollment itself has to get through the wall.)

Rotating the secret means updating three places; until all three are updated the
un-updated ones get a Vercel login page instead of JSON, which surfaces as
"server unreachable".

## Free-tier budget

| | Free tier | ferry's use |
|---|---|---|
| Turso storage | 5 GB | catalog + state + artwork; a 4000-episode library with artwork is tens of MB |
| Turso row writes | 10M/month | three devices syncing every few minutes is a few thousand |
| Turso row reads | 500M/month | not close |
| Vercel function invocations | Hobby limits | same order: a handful per device per hour |

Artwork is the only part that grows with the library, and it is capped: posters 120 KB,
thumbs 48 KB, 256 KB hard limit per blob, deduplicated by content hash so a season
poster is stored once however many episodes reference it. `GET /artwork/stats` reports
the total against a 512 MB soft budget.

## Troubleshooting

**Every route 500s, `/health` is fine.** Migrations have not run, or `FERRY_DB_URL` is
wrong. Run the migrate script; it prints which storage it connected to.

**The function fails to boot.** `src/index.ts` throws if `FERRY_DB_URL` is unset rather
than falling back to a local file — a serverless function writing progress to its own
ephemeral disk would "work" and then lose everything when the instance recycled.

**Everything returns a login page.** Deployment Protection is on and the client is not
sending the bypass header.

**`401` from one device only.** That credential was revoked, or its token was retyped
wrongly. Check `ferry-agent devices`; re-enroll under a *new* id if it was revoked.

**`429`.** Something is looping. The limit is 120 requests per device per minute.
