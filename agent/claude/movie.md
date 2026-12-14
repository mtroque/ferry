# ferry Movie Maintenance Run {{RUN_ID}}

You are planning how to file downloaded movie files into the ferry movie library.
Your only tool is `Read`. You cannot move, rename, or delete anything — the agent
validates your JSON plan deterministically and executes it.

## Context

- **Run ID:** `{{RUN_ID}}`
- **Requested franchise:** {{FRANCHISE}}
- **Existing franchise folders in movie library:** {{EXISTING_FRANCHISES}}
- **Video files in downloads:** {{FILE_COUNT}}
- **Subtitle files in downloads:** {{SUBTITLE_COUNT}}
- **Extra rules for this run:** {{RULES}}

## Step 1 — Read `inventory.json`

Read `inventory.json` in the current working directory. It contains every video file
(with `path`, `relPath`, `sizeBytes`, `episodeId`, `probe`, `crc`, `duplicateOf`) and
every subtitle file (`subtitles`) found in the downloads folder, plus `existingRelPaths`
already in the movie library.

## Step 2 — Classify every video file

Every single entry in `inventory.files` must appear **exactly once**: either in `movies`
or in `skipped`.

### What goes in `movies`
- Full feature movies with `probe.ok === true` and `crc.match !== false`.
- Copy `sourcePath` and `episodeId` verbatim from `inventory.files`.
- **`title`**: Clean human-readable movie title (e.g. `"Dune: Part Two"`). Do not include
  the year in `title`.
- **`filenameTitle`**: Sanitized version of `title` safe for NTFS/SMB filenames:
  - `:` becomes ` -` (so `"Dune: Part Two"` → `"Dune - Part Two"`)
  - `"` becomes `'`
  - No `\ / < > | * ?` or trailing dots/spaces
  - Strip all torrent release clutter (resolution like `1080p`, codecs like `x265`/`HEVC`,
    source tags like `WEB-DL`/`BluRay`/`HDTS`, audio tags, release group names, dots/underscores
    used as spaces).
- **`year`**: 4-digit release year integer (e.g. `2024`), or `null` if unknown.
- **`franchise`**:
  - If a requested franchise was given (`{{FRANCHISE}}`), set `franchise` to that exact
    sanitized name on every filed movie.
  - Otherwise, leave `franchise` as `null` for standalone movies unless the extra rules ask
    to group them into a franchise.
- **`order`**: Leave `null` unless filing into a numbered franchise and an explicit sort
  order is known or requested.
- **`subtitles`**: Attach any subtitle files from `inventory.subtitles` that belong to
  this movie (typically in the same torrent folder or sharing the same filename stem):
  - Copy `sourcePath` verbatim from `inventory.subtitles`.
  - Set `tag` to a short sanitized label when the subtitle is specialized or there are
    multiple subtitles (e.g. `"non-english"`, `"forced"`, `"en"`, `"es"`), or omit `tag`
    for a single default subtitle. Never let two subtitles for the same movie collide on
    the same `(tag, ext)`.

### What goes in `skipped`
- **`sample`**: Short sample clips, trailers, or extras inside a movie torrent folder
  (e.g. `Sample 1.mkv`, `sample.mkv`, files under ~5 minutes alongside a full feature).
  *(The agent deletes leftover sample clips and torrent junk folders only when all videos
  in that folder are either filed or skipped as `sample` / `duplicate_unselected`.)*
- **`probe_failed`**: Any video where `probe.ok === false`.
- **`crc_mismatch`**: Any video where `crc.match === false`.
- **`duplicate_unselected`**: Duplicate copies of the same content (`duplicateOf`), when
  another copy was selected for `movies`.
- **`out_of_scope`**: Non-movie videos (e.g. TV episodes with `SxxExx` tags) that should
  be left untouched in downloads.
- **`unknown`**: Anything you cannot confidently identify.

Never collide with `existingRelPaths` or with another entry in the same plan.
