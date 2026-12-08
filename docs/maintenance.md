# The maintenance pipeline

`ferry-agent maintain` is what runs after a torrent finishes. It takes a messy downloads
folder and produces a correctly named, NFO'd, artworked library — with no approval step.

There is no approval step because approval is not what makes this safe. Deterministic
code makes it safe. Claude never touches the filesystem; it returns a JSON plan, and a
validator rejects the plan outright if it violates any hard rule.

```
inventory  ──►  claude -p  ──►  validate  ──►  execute  ──►  push
(all I/O)       (judgment)      (hard rules)   (all I/O)     (catalog
                                                              + artwork)
                                     │
                                     └─ any violation ⇒ abort, change nothing
```

## 1. Inventory (deterministic)

The agent walks the configured downloads folder and builds `inventory.json`:

```jsonc
{
  "runId": "20261208-0132",
  "mode": "local",                       // from the target show's show.json
  "show": { "name": "One Piece", "source": "local", "existingSeasons": [1, 2, 3] },
  "rules": "Only file the Thriller Bark arc this run.",   // per-run rules, optional
  "files": [
    {
      "path": "downloads/[One Pace][496-498] Post-Enies Lobby 01 [1080p][8A2F19C3].mkv",
      "sizeBytes": 1374389534,
      "episodeId": "<64 hex>",
      "probe": { "ok": true, "durationMs": 1420000, "videoCodec": "h264",
                 "audioLangs": ["ja"], "subtitleCodecs": ["ass"],
                 "embeddedTitle": "Post-Enies Lobby 01" },
      "crc": { "fromFilename": "8A2F19C3", "computed": "8A2F19C3", "match": true },
      "frames": ["frames/<episodeId>/p25.png", "…/p40.png", "…/p55.png", "…/p70.png"]
    }
  ],
  "library": { "root": "/srv/media", "existing": ["One Piece/Season 1/…", "…"] }
}
```

Everything here is measured, not guessed:

* **ffprobe** every file. A probe failure is recorded, not hidden — and a file that
  fails probing is never moved.
* **CRC32** is both parsed from the filename (the `[8A2F19C3]` convention fan groups
  use) and computed from the bytes. A mismatch means a corrupt download; the file is
  left alone and reported.
* **Episode ID** per [episode-id.md](./episode-id.md), which is also how duplicate
  copies of the same file are detected before Claude sees them.
* **Candidate frames** at 25/40/55/70% of runtime, extracted into the state directory's
  scratch area — never into the library.
* **TMDB context** (`"source": "tmdb"` shows only): search results plus season/episode
  listings are fetched and embedded so Claude matches against real data instead of
  recalling it.

## 2. Claude (judgment only)

Invocation — this uses the logged-in Claude Code subscription, **not** the API:

```bash
claude -p "<prompt>"                       \
  --output-format json                     \
  --json-schema "$(cat plan.schema.json)"  \
  --tools Read                             \
  --permission-mode dontAsk                \
  --add-dir "<scratch dir>"
```

* `--tools Read` restricts the session to exactly one built-in tool. No `Write`, no
  `Edit`, no `Bash`. Claude *cannot* modify the filesystem, so "Claude should not move or
  delete files" is enforced rather than requested.
* `--json-schema` makes the installed CLI (2.1.x) do structured-output validation itself;
  `--output-format json` wraps the result in an envelope the agent parses. Both were
  checked against `claude --help` on this machine.
* **Fallback**, used automatically if the installed CLI lacks `--json-schema`: the prompt
  requires a single fenced ```json block, and the agent extracts it. Either way the
  result is validated against the schema in
  [`packages/shared/src/plan.ts`](../packages/shared/src/plan.ts) — the CLI's validation
  is never trusted on its own.
* The working directory is the run's scratch directory, which holds `inventory.json` and
  the candidate frames. That is the only directory Claude can read.
* On a schema failure the agent retries **once**, appending the validation errors to the
  prompt. A second failure aborts the run.

Claude decides, and only decides:

1. **Classification** — show, season, episode per file, or `unknown` with a reason.
2. **Source selection** — when duplicates exist (batch vs. loose), which copy to use,
   following the per-run rules passed in.
3. **Titles** — the exact title for the NFO and a sanitized variant for the filename.
4. **Artwork frames** — which candidate frame becomes the season poster and thumb.
5. **Warnings** — gaps, duplicates, out-of-scope arcs, anything ambiguous.

Prompts live in [`agent/claude/`](../agent/claude): a shared core plus two modes.

### `local` mode — One Pace and other fan edits

* Titles come from embedded metadata or the filename; fallback `<Arc Name> NN`.
* Season numbering continues from the highest existing season for that show.
* Artwork is rendered from the extracted frames. Prefer character or establishing
  shots; avoid black frames, title cards, motion blur and subtitle-heavy frames.
* Season description is exactly `One Pace edit of the <arc> arc.`
* Long arc titles (`Post-Enies Lobby`) must wrap or scale to fit the poster.

### `tmdb` mode — official Western shows

* Claude matches files to TMDB show/season/episode, handling absolute vs. seasonal
  numbering, specials, multi-episode files and mismatched release names.
* Any match it is not confident about is flagged, never guessed.
* The agent then pulls titles, overviews, air dates, posters, season art and episode
  stills from TMDB. Claude does not invent any of it.

Mode is per show, from `show.json` in the show's library folder:

```json
{ "source": "local" }
{ "source": "tmdb", "tmdbId": 1399 }
```

## 3. Validation (the part that actually keeps the library safe)

Every rule below aborts the entire run. There is no partial execution and no "skip the
bad entry and carry on": a plan that is wrong about one file is evidence the
classification pass was wrong, not that one file is unlucky.

| Rule | Why |
|---|---|
| Never overwrite an existing file — video, NFO, artwork, log or manifest | A collision means two files claim one identity. Resolving that by writing is how libraries lose episodes. |
| Never re-encode, remux or modify video content | The plan vocabulary has no verb for it. Moves and renames only. |
| Never touch anything outside the library root and downloads folder | Paths are resolved and prefix-checked after symlink resolution. |
| Never move into or out of an **existing** season folder | New files may only create a season that does not exist yet. A plan that reaches into Season 3 is rejected. |
| Classification uses **full** arc/show names, never substrings | `Post-Enies Lobby` ≠ `Enies Lobby`. Tested explicitly in [`packages/shared/test/plan.test.ts`](../packages/shared/test/plan.test.ts). |
| Unprobeable, CRC-failing or `unknown` files are left untouched and reported | Never act on a file we could not read. |
| Unselected duplicates are left in place and reported with sizes | Deleting the copy you did not pick is unrecoverable. |
| Out-of-scope arcs/seasons are left untouched and reported | Per-run scope is a boundary, not a hint. |
| Gaps or duplicate episode numbers within a new season abort the run | Both mean the classification is wrong. |
| A chosen source file that is missing or broken aborts the run | It never silently substitutes the other copy. |

Plus structural validation: every referenced path must exist in the inventory, every
frame must be one of the candidates offered, and every target filename must survive
sanitisation unchanged.

## 4. Execution (deterministic)

Only after the plan is fully valid:

1. Move/rename videos into `<library>/<Show>/<season folder>/` (see [Naming](#naming)).
2. Write NFOs.
3. Render artwork from the chosen frames.
4. Write the run log, `renames.csv`, `undo.json`, `plan.json` and `inventory.json`.
5. Re-scan, push the season's artwork, then register the new episodes with the server.

Artwork goes up **before** the catalog rows that reference it, so a device never sees a
catalog entry pointing at a blob that does not exist yet. Only the seasons this run
touched are considered; an untouched season's artwork is already on the server, and the
content-hash check means an unchanged poster uploads nothing.

Moves are `rename(2)` where possible, falling back to copy+fsync+unlink across devices.
The undo manifest is written **before** the first move and flushed after each one, so a
crash mid-run still leaves a usable manifest.

### Naming

```
<Show>/<season folder>/<Show> - SxxExx - <title>.<original ext>
```

The season folder depends on the mode:

| Mode | Folder | Example |
|---|---|---|
| `local` | `Season NN - <Arc>` | `One Pace/Season 19 - Enies Lobby/` |
| `tmdb`  | `Season NN`         | `Silo (2023)/Season 03/` |

Arc-split fan edits are unreadable without the arc name — `Season 19` through
`Season 23` of One Pace tells you nothing — while a TMDB season title is usually the
literal string "Season 4", where the suffix would be noise.

**Reading accepts both forms**, padded or not, so a library filed either way is fully
visible to `scan`, `cleanup` and the validator. The grammar lives in one place,
[`packages/shared/src/naming.ts`](../packages/shared/src/naming.ts); the mode rule is
`seasonDirTitleForMode`, which the validator's collision check and the executor both
call so they cannot build different paths for the same season.

```
One Pace/Season 19 - Enies Lobby/One Pace - S19E12 - Pirates vs. CP9.mkv
Silo (2023)/Season 03/Silo (2023) - S03E01 - The Engineer.mkv
```

Sanitisation for Windows and SMB: `:` → ` -`, `"` → `'`, and `\ / < > | * ?` plus
control characters removed; trailing dots and spaces stripped; reserved device names
(`CON`, `NUL`, `COM1`, …) suffixed. Release clutter — group tags, resolution, chapter
ranges, hashes — is stripped. **The unsanitized title goes in the NFO.**

### NFOs (Jellyfin/Kodi style)

`season.nfo` carries season number, title and description. Episode NFOs carry title,
showtitle, season and episode in `local` mode; `tmdb` mode may add the TMDB overview and
air date. Plots, ratings and cast are **never invented** — a field with no verified
source is omitted.

### Artwork

* `poster.jpg` ≈ 1000×1500 — large arc/season title, smaller show name
* `thumb.jpg` ≈ 1280×720
* `folder.jpg` — a byte copy of the poster

Rendered by one shared layout module ([`agent/src/maintain/artwork.ts`](../agent/src/maintain/artwork.ts))
using ffmpeg for extraction and ImageMagick for composition, so poster and thumb can
never drift apart stylistically. Long titles wrap, then scale down, so
`Post-Enies Lobby` fits without being clipped.

Those are the **library** copies, full size, for Jellyfin and Kodi. A second, much
smaller derivative is made for the server by
[`agent/src/artwork-sync.ts`](../agent/src/artwork-sync.ts) — 600×900 at 120 KB,
480×270 at 48 KB — and is what the phone and the tablet actually draw. Those derivatives
are cached in the state directory under their own content hash, never in the media tree,
and are uploaded only when the server says it does not already have that hash. See
[sync-protocol.md](./sync-protocol.md#artwork).

## 5. Logs and undo

Everything lands in the **state directory**, never in the media folder:

```
<state>/runs/20261208-013200/
  log.txt        everything done, skipped, warned; source selections; unused duplicates
  renames.csv    original_path,new_path
  undo.json      moves in reverse order
  plan.json      Claude's raw plan
  inventory.json what Claude was given
```

`ferry-agent undo <run-id>` reverses exactly that run:

* moves back in reverse order;
* **never overwrites** — if an original path is now occupied it skips and reports;
* removes the NFOs and artwork the run created (and only those);
* leaves everything else alone, including anything a later run touched.

Old runs are pruned to the last `keepRuns` (configurable, default 30). Because logs live
outside the library, pruning never walks the media tree.

## Testing

* `agent/test/maintain.integration.test.ts` builds a temp library of tiny `testsrc`
  videos, runs maintenance with a **stubbed Claude** (a script that prints a canned
  plan in the real CLI envelope), then runs `undo` and asserts the tree matches the
  original byte for byte.
* `packages/shared/test/plan.test.ts` covers the validator, including the
  `Post-Enies Lobby` / `Enies Lobby` substring case, collisions, gaps, duplicate episode
  numbers and out-of-root paths.

## Triggering it

Point the torrent client's on-completion hook at:

```bash
ferry-agent maintain --downloads "%D" --show "One Piece" --rules "Only Thriller Bark this run."
```

`--rules` is free text passed straight through to Claude as the per-run rules. Exit code
is `0` on success, `2` on a validated abort (nothing changed), `1` on an unexpected
error.
