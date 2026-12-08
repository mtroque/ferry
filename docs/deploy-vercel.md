# Deploying the server to Vercel

The server is a Hono app deployed as a Vercel Function in `hnd1` (Tokyo), backed by a
Turso database in `aws-ap-northeast-1` (also Tokyo). Both free tier.

Tokyo rather than Singapore because the function and the database have to be in the
*same* region, and Turso's Marketplace does not offer Singapore — see
[Why the function is in `hnd1`](#why-the-function-is-in-hnd1-not-sin1).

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

# From the repo root (see "Link and deploy" for why the root and not server/).
npx vercel@latest integration add tursocloud/database \
  --non-interactive --name ferry-db --billing-plan starter --meta region=hnd1
```

Two details the CLI does not spell out:

* the free plan is called **`starter`**, not `free`;
* `--meta region=` accepts only `iad1`, `cle1`, `pdx1`, `dub1`, `bom1`, `hnd1`. Without
  it you get `iad1`, which is the wrong side of the planet.

**Nothing to map.** The integration sets `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`
and keeps owning them, and the server reads those names directly. Copying them into
`FERRY_DB_*` would work right up until the integration rotated the token, and then fail
with an opaque 401 — so don't.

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
# From the repo root, not from server/.
npx vercel@latest link --yes --project ferry-server
npx vercel@latest deploy --prod
```

**Deploy from the repo root.** A CLI deploy uploads the directory it is run from, so
deploying from `server/` leaves the workspace root behind — no `bun.lock`, no
`packages/shared` — and the remote build falls back to npm and dies on `workspace:*`.
That is why the entry Vercel detects is the root `index.ts` and the ignore list is
`.vercelignore`; everything of substance is still in `server/`.

Vercel detects Hono from the default-exported app in `index.ts`, installs the bun
workspace, and builds a single Node-runtime function.

### Why the function is in `hnd1`, not `sin1`

`server/vercel.json` pins one region (the Hobby plan allows exactly one), and it is
Tokyo rather than Singapore. **The function must sit in the same region as the
database.** The merge rules are read-then-write inside a transaction, so a single
`/sync` costs around a dozen function-to-database round trips; the device-to-function
hop is paid once. Co-locating turns a cross-region sync of roughly a second into one of
under a hundred milliseconds, even though the device is now one long hop from the
function instead of one short one.

Turso's Marketplace offers `iad1`, `cle1`, `pdx1`, `dub1`, `bom1` and `hnd1` — no
Singapore — and Tokyo is the closest of those. If you want true Singapore co-location,
provision the database by hand with the Turso CLI in `aws-ap-southeast-1` (Route B
above), then set `"regions": ["sin1"]`. That is the only reason Route B still earns its
place.

Note also that `vercel.json` rejects any key it does not recognise, including a `"//"`
comment — which is why this explanation is here and not in the file.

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
npx vercel@latest env pull .env.production.local --environment production --yes
set -a; . ./.env.production.local; set +a      # TURSO_DATABASE_URL + TURSO_AUTH_TOKEN
bun run server/scripts/migrate.ts
rm .env.production.local                        # it holds a live token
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
# With the production environment loaded, as above.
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
| Turso storage | 5 GB (`starter`) | catalog + state + artwork; a 4000-episode library with artwork is tens of MB |
| Turso row writes | 10M/month | three devices syncing every few minutes is a few thousand |
| Turso row reads | 500M/month | not close |
| Vercel function invocations | Hobby limits | same order: a handful per device per hour |

Artwork is the only part that grows with the library, and it is capped: posters 120 KB,
thumbs 48 KB, 256 KB hard limit per blob, deduplicated by content hash so a season
poster is stored once however many episodes reference it. `GET /artwork/stats` reports
the total against a 512 MB soft budget.

## Troubleshooting

**Every route 500s, `/health` is fine.** Migrations have not run, or the database URL is
wrong. Run the migrate script; it prints which storage it connected to.

**`FUNCTION_INVOCATION_FAILED` on every route, including `/health`.** The entry failed to
load. Check `vercel logs --deployment <url>`. The two that have actually happened:
`"type": "module"` missing from the root `package.json`, and an import specifier ending
in `.ts` — Vercel transpiles each file to `.js` in place but does not rewrite
specifiers, so intra-repo imports must be written `./thing.js` even though the file is
`thing.ts`.

**The function fails to boot.** `src/index.ts` throws if `FERRY_DB_URL` is unset rather
than falling back to a local file — a serverless function writing progress to its own
ephemeral disk would "work" and then lose everything when the instance recycled.

**Everything returns a login page.** Deployment Protection is on and the client is not
sending the bypass header.

**`401` from one device only.** That credential was revoked, or its token was retyped
wrongly. Check `ferry-agent devices`; re-enroll under a *new* id if it was revoked.

**`429`.** Something is looping. The limit is 120 requests per device per minute.
