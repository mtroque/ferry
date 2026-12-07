## Mode: `tmdb` — official shows

`inventory.json` carries a `tmdb` block (present: {{TMDB_PRESENT}}) with the search
results, the show, and every season TMDB knows about, including each episode's number,
name and air date. Match against **that data**, never against what you remember about
the show.

Your job is the matching, and only the matching. The agent fetches the titles,
overviews, air dates, posters, season art and episode stills afterwards.

**What to work out:**

* **Which TMDB show** this is, if `tmdbId` was not pinned in `show.json`. Use the search
  results; prefer an exact name and a plausible first-air date.
* **Absolute vs. seasonal numbering.** Release names often use absolute episode numbers
  (`Show - 37`) where TMDB uses season/episode (`S03E01`). Use the per-season episode
  counts in the context to convert, and put the TMDB season and episode in
  `season`/`episode`.
* **Specials.** TMDB season 0. File them as season 0 only if the context actually lists
  them there; otherwise mark the file `unknown`.
* **Multi-episode files.** A single file covering two episodes (`S01E01-E02`) cannot be
  represented by one episode entry. Mark it `skipped` with reason `unknown` and say in
  `detail` which episodes it spans.
* **Mismatched release names.** Release titles are frequently wrong or abbreviated.
  Trust runtime, episode order and the air-date sequence over the release name's wording.

**Confidence is part of the output.** Every episode entry in this mode should carry a
`tmdb` object with `confident: true|false`, the TMDB `seasonNumber`/`episodeNumber` you
matched, and a `note` when anything needed interpretation. Set `confident: false` rather
than guessing — but note that a season containing a non-contiguous or duplicated episode
number still aborts the run, so if you cannot resolve a file, `skipped` with reason
`unknown` is the correct answer.

**Titles.** Use the TMDB episode name as `title`, and its sanitized form as
`filenameTitle`. Do not append or invent subtitles.

**`seasonTitle`** is the TMDB season name (`Season 3`, or a named season when TMDB has
one). **`seasonDescription`** is the TMDB season overview; use `""` only if TMDB has
none, and never write one yourself.

**Artwork.** Still pick `posterFrame` and `thumbFrame` from the candidate frames — the
agent prefers TMDB art when it exists and falls back to the rendered frames, so your
choice is the fallback, not dead weight.
