## Mode: `local` — One Pace and other fan edits

There is no external metadata source. Everything comes from the files.

**Titles**, in order of preference:

1. `probe.embeddedTitle`, when it is a real title and not a release string.
2. The filename with release clutter stripped.
3. `<Arc Name> NN` — the arc name followed by the zero-padded episode number, e.g.
   `Post-Enies Lobby 03`.

**Season numbering** continues from the highest existing season. Existing seasons are
{{EXISTING_SEASONS}}, so this run's first new season is **{{NEXT_SEASON}}**. If you are
filing more than one arc, number them consecutively from there. Never reuse or renumber
an existing season.

**`seasonTitle`** is the arc name, complete and unabbreviated: `Post-Enies Lobby`, not
`Enies Lobby` and not `Post Enies`.

**`seasonDescription`** for One Pace must be exactly:

```
One Pace edit of the <arc> arc.
```

with `<arc>` being the same string as `seasonTitle`. The validator compares it
character for character. For a non-One Pace fan edit, write one plain factual sentence;
do not describe the plot.

**Artwork.** The poster is rendered from your chosen frame with the arc title set large
and the show name smaller beneath it, so pick a frame that still reads with text over
its lower half. Long arc titles like `Post-Enies Lobby` are wrapped and scaled to fit by
the renderer — you do not need to shorten anything to make it fit, and you must not.

**Episode NFOs in this mode carry only** title, showtitle, season and episode. Do not
supply TMDB fields; there is no TMDB data in a `local` run.
