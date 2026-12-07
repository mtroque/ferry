---
name: ferry-maintenance
description: Classify a ferry downloads folder into show/season/episode and return a validated JSON plan. Use when invoked by `ferry-agent maintain`, or when asked to dry-run the classification step against an existing inventory.json.
---

# ferry maintenance classification

`ferry-agent maintain` runs this headlessly via `claude -p`, so the instructions the
pipeline actually uses are the plain templates next to this file:

| File | Role |
|---|---|
| `core.md` | shared instructions: inputs, hard rules, output contract |
| `local.md` | One Pace and other fan edits — titles from metadata/filenames, frame artwork |
| `tmdb.md` | official shows — match files to TMDB season/episode |

The agent reads `core.md` plus the file for the run's mode, substitutes `{{RUN_ID}}`,
`{{SHOW}}`, `{{MODE}}`, `{{EXISTING_SEASONS}}`, `{{NEXT_SEASON}}`, `{{RULES}}`,
`{{KNOWN_NAMES}}`, `{{FILE_COUNT}}` and `{{TMDB_PRESENT}}`, and passes the result as the
prompt. Keeping them as templates rather than skill prose is deliberate: the headless
run must not depend on skill discovery working inside a non-interactive session.

## Invocation used by the agent

```bash
claude -p "<core.md + <mode>.md>"        \
  --output-format json                   \
  --json-schema "<plan schema>"          \
  --tools Read                           \
  --permission-mode dontAsk              \
  --add-dir "<state>/scratch/<runId>"
```

Run from `<state>/scratch/<runId>`, which holds `inventory.json` and the candidate
frames. `Read` is the only tool, so this session cannot modify the filesystem.

## Doing it by hand

To re-run the judgment step against a past run's inventory without touching the library:

```bash
cd ~/.local/share/ferry/scratch/20261208-013200
claude -p "$(cat /path/to/ferry/agent/claude/core.md /path/to/ferry/agent/claude/local.md)" --tools Read
```

Substitutions will not be filled in, so read the values out of `inventory.json`
(`runId`, `show`, `mode`, `show.existingSeasons`, `rules`, `knownNames`) and follow them
from there. The output is a plan for inspection only — the agent will not execute a plan
it did not request, because `validatePlan` checks `runId` against the inventory it built.
