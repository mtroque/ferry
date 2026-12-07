#!/usr/bin/env bun
/**
 * Stand-in for `claude -p` in tests.
 *
 * It behaves like the real thing in the ways that matter: it is spawned with the run's
 * scratch directory as its cwd, it reads `inventory.json` from there, and it prints the
 * same JSON envelope the CLI prints. It never writes anything.
 *
 * FERRY_STUB_PLAN selects what kind of plan to return, so the integration test can
 * check that bad plans abort without touching the library:
 *
 *   good       (default) a correct plan
 *   substring  names the arc "Enies Lobby" for Post-Enies Lobby files
 *   collision  files into an existing season
 *   gap        leaves a hole in the episode numbering
 *   omit       says nothing about one of the files
 *   garbage    returns prose instead of a plan
 */
import { readFileSync } from "node:fs";

// `--help` capability probe: claim no --json-schema so the fenced-JSON path is used.
if (process.argv.includes("--help")) {
  console.log("Usage: claude [options] [command] [prompt]\n  -p, --print\n  --output-format <format>\n  --tools <tools...>\n");
  process.exit(0);
}

const kind = process.env.FERRY_STUB_PLAN ?? "good";
if (kind === "garbage") {
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "I had a look and I am not sure what these files are." }));
  process.exit(0);
}

const inventory = JSON.parse(readFileSync("inventory.json", "utf8"));
const usable = inventory.files
  .filter((f: any) => f.probe.ok && f.crc.match !== false)
  .sort((a: any, b: any) => a.relPath.localeCompare(b.relPath));
const broken = inventory.files.filter((f: any) => !f.probe.ok || f.crc.match === false);

const existing: number[] = inventory.show.existingSeasons;
const nextSeason = (existing.length > 0 ? Math.max(...existing) : 0) + 1;
const season = kind === "collision" ? (existing[0] ?? nextSeason) : nextSeason;
const arc = kind === "substring" ? "Enies Lobby" : "Post-Enies Lobby";

const planned = (kind === "omit" ? usable.slice(0, -1) : usable).map((file: any, i: number) => {
  const number = kind === "gap" && i === usable.length - 1 ? i + 3 : i + 1;
  const title = `${arc} ${String(number).padStart(2, "0")}`;
  return {
    sourcePath: file.path,
    episodeId: file.episodeId,
    season,
    episode: number,
    title,
    filenameTitle: title,
  };
});

const frames: string[] = usable.flatMap((f: any) => f.frames);
const plan = {
  runId: inventory.runId,
  show: inventory.show.name,
  mode: inventory.mode,
  episodes: planned,
  skipped: [
    ...broken.map((f: any) => ({
      path: f.path,
      reason: f.probe.ok ? "crc_mismatch" : "probe_failed",
      detail: f.probe.ok ? `CRC ${f.crc.fromFilename} does not match ${f.crc.computed}` : String(f.probe.error),
    })),
    ...(kind === "omit"
      ? []
      : usable.slice(planned.length).map((f: any) => ({
          path: f.path,
          reason: "unknown",
          detail: "left over in this stub plan",
        }))),
  ],
  seasons: [
    {
      season,
      seasonTitle: arc,
      seasonDescription: `One Pace edit of the ${arc} arc.`,
      posterFrame: frames[0] ?? "",
      thumbFrame: frames[1] ?? frames[0] ?? "",
    },
  ],
  warnings: [`stub plan (${kind})`],
};

// The real CLI wraps the model's text in this envelope; the agent must find the fenced
// block inside it.
console.log(
  JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    num_turns: 2,
    result: ["Here is the plan.", "", "```json", JSON.stringify(plan, null, 2), "```"].join("\n"),
  }),
);
