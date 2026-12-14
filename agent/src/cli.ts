#!/usr/bin/env bun
/**
 * ferry-agent CLI.
 *
 *   scan                      walk the library, compute IDs, push catalog + artwork
 *   serve                     file server for the devices (Range support, /health)
 *   daemon                    serve + periodic re-scan; what starts on login
 *   maintain --show <name>    the Claude Code maintenance pipeline
 *   cleanup                   delete fully watched seasons
 *   undo <run-id>             reverse one maintenance run
 *   runs                      list runs kept in the state directory
 *   status                    config, reachability and index summary
 *   devices                   list credentials; --revoke <id> to kill one
 *   enroll                    print a one-time code for a phone or tablet
 *
 * Exit codes: 0 success, 1 unexpected error, 2 a validated abort (nothing changed).
 */
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { loadAgentConfig, type AgentConfig } from "./config.js";
import { cleanup } from "./cleanup.js";
import { Logger } from "./log.js";
import { maintain, pruneRuns } from "./maintain/index.js";
import { maintainMovies } from "./maintain/movies.js";
import { loadIndex } from "./library.js";
import { RUN_ID_PATTERN, formatRunId, statePaths } from "./paths.js";
import { daemon } from "./daemon.js";
import { queueNextOnePaceArc } from "./onepace-next.js";
import { clientFor, scan } from "./scan.js";
import { serve, AGENT_VERSION } from "./serve.js";
import { undoRun } from "./undo.js";

const USAGE = `ferry-agent ${AGENT_VERSION}

  ferry-agent scan [--no-register] [--no-probe]
  ferry-agent serve
  ferry-agent daemon [--rescan-minutes <n>]
  ferry-agent maintain --show <name> [--downloads <dir>] [--rules <text>]
                       [--mode local|tmdb] [--no-register]
  ferry-agent maintain --movie [--franchise <name>] [--downloads <dir>]
                       [--rules <text>] [--keep-leftovers] [--no-register]
  ferry-agent cleanup [--show <name>] [--dry-run]
  ferry-agent onepace next [--dry-run] [--arc <name>] [--no-maintain]
                           [--background] [--category <name>]
                           [--save-path <dir>] [--offline]
  ferry-agent undo <run-id>
  ferry-agent runs [--prune]
  ferry-agent status
  ferry-agent devices [--revoke <device-id>]
  ferry-agent enroll [--name <label>]

Global:
  --config <path>   agent config file (default: FERRY_AGENT_CONFIG, then the
                    platform config directory, then ./agent.config.json)
  --quiet           do not echo the log to the terminal
`;

interface Args {
  command: string;
  positional: string[];
  flags: Map<string, string | true>;
}

const BOOLEAN_FLAGS = new Set([
  "help",
  "quiet",
  "no-register",
  "no-probe",
  "dry-run",
  "no-maintain",
  "background",
  "offline",
  "prune",
  "movie",
  "keep-leftovers",
]);

export function parseArgs(argv: string[]): Args {
  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }
    const eq = token.indexOf("=");
    if (eq !== -1) {
      flags.set(token.slice(2, eq), token.slice(eq + 1));
      continue;
    }
    const name = token.slice(2);
    if (BOOLEAN_FLAGS.has(name)) {
      flags.set(name, true);
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(name, next);
      i += 1;
    } else {
      flags.set(name, true);
    }
  }
  return { command: positional.shift() ?? "", positional, flags };
}

const str = (flags: Map<string, string | true>, name: string): string | undefined => {
  const value = flags.get(name);
  return typeof value === "string" ? value : undefined;
};

function commandLogger(config: AgentConfig, command: string, quiet: boolean): Logger {
  const file = join(statePaths(config.stateDir).logsDir, `${command}-${formatRunId(new Date())}.log`);
  return new Logger(file, !quiet);
}

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  if (args.command === "" || args.command === "help" || args.flags.has("help")) {
    console.log(USAGE);
    return args.command === "" ? 1 : 0;
  }

  const { config, path } = loadAgentConfig(str(args.flags, "config"));
  const quiet = args.flags.has("quiet");
  const log = commandLogger(config, args.command, quiet);
  log.info(`ferry-agent ${AGENT_VERSION}, config ${path}`);

  switch (args.command) {
    case "scan": {
      await scan(config, log, {
        register: !args.flags.has("no-register"),
        probe: !args.flags.has("no-probe"),
      });
      return 0;
    }

    case "serve": {
      await serve(config, log);
      return 0;
    }

    case "daemon": {
      const minutes = str(args.flags, "rescan-minutes");
      await daemon({
        config,
        log,
        ...(minutes !== undefined && /^\d+$/.test(minutes) ? { rescanMinutes: Number(minutes) } : {}),
      });
      return 0;
    }

    case "maintain": {
      const isMovie = args.flags.has("movie");
      const show = str(args.flags, "show");
      if (isMovie && show) {
        console.error("maintain accepts either --show <name> or --movie, not both");
        return 1;
      }
      if (isMovie) {
        const result = await maintainMovies({
          config,
          log,
          ...(str(args.flags, "downloads") ? { downloadsDir: str(args.flags, "downloads")! } : {}),
          ...(str(args.flags, "franchise") ? { franchise: str(args.flags, "franchise")! } : {}),
          ...(str(args.flags, "rules") ? { rules: str(args.flags, "rules")! } : {}),
          cleanLeftovers: !args.flags.has("keep-leftovers"),
          register: !args.flags.has("no-register"),
        });

        if (result.status === "aborted") {
          console.error(
            `\nmaintain --movie aborted: the plan broke ${result.violations.length} rule(s). ` +
              `Nothing on disk was changed.\n  log: ${result.run.log}\n  plan: ${result.run.plan}`,
          );
          return 2;
        }
        if (result.status === "nothing-to-do") {
          console.log("nothing to do: no video files in the downloads folder");
          return 0;
        }
        const subCount = result.result.filed.reduce((n, f) => n + f.subtitles.length, 0);
        const posterCount = result.result.filed.filter((f) => f.posterRelPath).length;
        const subNote = subCount > 0 ? `, ${subCount} subtitle(s)` : "";
        const posterNote = posterCount > 0 ? `, ${posterCount} poster(s)` : "";
        const cleanNote =
          result.result.cleanedDirs.length > 0
            ? `, ${result.result.cleanedDirs.length} leftover folder(s) cleaned`
            : "";
        console.log(
          `\nmaintain ${result.runId} completed: ${result.result.filed.length} movie(s) filed${subNote}${posterNote}${cleanNote}.\n` +
            `  log:  ${result.run.log}\n  undo: ferry-agent undo ${result.runId}`,
        );
        return 0;
      }

      if (!show) {
        console.error("maintain needs --show <name> or --movie");
        return 1;
      }
      const mode = str(args.flags, "mode");
      if (mode !== undefined && mode !== "local" && mode !== "tmdb") {
        console.error(`--mode must be "local" or "tmdb"`);
        return 1;
      }
      const result = await maintain({
        config,
        log,
        showName: show,
        ...(str(args.flags, "downloads") ? { downloadsDir: str(args.flags, "downloads")! } : {}),
        ...(str(args.flags, "rules") ? { rules: str(args.flags, "rules")! } : {}),
        ...(mode ? { mode } : {}),
        register: !args.flags.has("no-register"),
      });

      if (result.status === "aborted") {
        console.error(
          `\nmaintain aborted: the plan broke ${result.violations.length} rule(s). ` +
            `Nothing on disk was changed.\n  log: ${result.run.log}\n  plan: ${result.run.plan}`,
        );
        return 2;
      }
      if (result.status === "nothing-to-do") {
        console.log("nothing to do: no video files in the downloads folder");
        return 0;
      }
      console.log(
        `\nmaintain ${result.runId} completed: ${result.result.filed.length} episode(s) filed.\n` +
          `  log:  ${result.run.log}\n  undo: ferry-agent undo ${result.runId}`,
      );
      return 0;
    }

    case "cleanup": {
      try {
        const report = await cleanup({
          config,
          log,
          dryRun: args.flags.has("dry-run"),
          ...(str(args.flags, "show") ? { show: str(args.flags, "show")! } : {}),
        });
        const verb = args.flags.has("dry-run") ? "would delete" : "deleted";
        console.log(
          `\ncleanup: ${verb} ${report.deletedSeasons.length} season(s); ` +
            `${report.decisions.filter((d) => !d.deletable).length} kept; ` +
            `${report.strayFiles.length} stray file(s) reported`,
        );
        return 0;
      } catch (e) {
        console.error(`cleanup deleted nothing: ${(e as Error).message}`);
        return 1;
      }
    }

    case "onepace": {
      const sub = args.positional[0] ?? "";
      if (sub !== "next") {
        console.error(`unknown onepace subcommand "${sub}". Expected: ferry-agent onepace next`);
        return 1;
      }
      const report = await queueNextOnePaceArc({
        config,
        log,
        dryRun: args.flags.has("dry-run"),
        offline: args.flags.has("offline"),
        autoMaintain: !args.flags.has("no-maintain"),
        background: args.flags.has("background"),
        ...(str(args.flags, "arc") ? { arc: str(args.flags, "arc")! } : {}),
        ...(str(args.flags, "category") ? { category: str(args.flags, "category")! } : {}),
        ...(str(args.flags, "save-path") ? { savePath: str(args.flags, "save-path")! } : {}),
      });

      if (report.status === "up-to-date") {
        console.log(
          `\nonepace next: already up to date` +
            (report.latest ? ` (latest: #${report.latest.index + 1} ${report.latest.arc.title})` : ""),
        );
        return 0;
      }

      const target = report.target!;
      const seasonTag = target.seasonNumber ? `Season ${String(target.seasonNumber).padStart(2, "0")} - ` : "";

      if (report.status === "maintain-aborted" && report.maintainOutcome?.status === "aborted") {
        console.error(
          `\nonepace next: ${seasonTag}${target.arc.title} downloaded and removed from qBittorrent, ` +
            `but maintain aborted (${report.maintainOutcome.violations.length} rule violation(s)).\n` +
            `  files left in: ${report.savePath}\n` +
            `  log:           ${report.maintainOutcome.run.log}\n` +
            `  plan:          ${report.maintainOutcome.run.plan}`,
        );
        return 2;
      }

      if (report.status === "maintained" && report.maintainOutcome?.status === "completed") {
        console.log(
          `\nonepace next: ${seasonTag}${target.arc.title} downloaded and filed ` +
            `(${report.maintainOutcome.result.filed.length} episode(s)).\n` +
            `  log:  ${report.maintainOutcome.run.log}\n` +
            `  undo: ferry-agent undo ${report.maintainOutcome.runId}`,
        );
        return 0;
      }

      const header =
        report.status === "dry-run"
          ? `would queue ${report.queued.length} torrent(s) for ${seasonTag}${target.arc.title}`
          : report.status === "already-queued"
            ? `${seasonTag}${target.arc.title} is already in qBittorrent`
            : report.status === "queued-background"
              ? `queued ${report.queued.length} torrent(s) for ${seasonTag}${target.arc.title} (handed off to ferry-agent daemon)`
              : `queued ${report.queued.length} torrent(s) for ${seasonTag}${target.arc.title}`;

      console.log(`\nonepace next: ${header}`);
      if (report.latest) {
        console.log(
          `  latest detected: #${report.latest.index + 1} ${report.latest.arc.title} (${report.latest.source})`,
        );
      }
      if (report.savePath) {
        console.log(`  staging dir:     ${report.savePath}`);
      }
      for (const t of report.queued) {
        const meta = [t.resolution ? `${t.resolution}p` : null, t.sizeLabel, t.supersededRange ? `superseded ${t.supersededRange}` : null]
          .filter(Boolean)
          .join(", ");
        console.log(`  + ${t.label}${meta ? ` (${meta})` : ""}`);
      }
      if (report.alreadyQueued.length > 0) {
        console.log(`  (${report.alreadyQueued.length} torrent(s) already in qBittorrent, skipped)`);
      }
      if (report.status === "queued-background") {
        console.log("  ferry-agent daemon will remove the finished torrent(s) and run maintain automatically.");
      }
      return 0;
    }

    case "undo": {
      const runId = args.positional[0];
      if (!runId) {
        console.error("undo needs a run id, e.g. ferry-agent undo 20261208-013200");
        return 1;
      }
      const report = await undoRun(config, log, runId);
      const stuck = report.skippedMoves.length + report.skippedDeletes.length;
      console.log(
        `\nundo ${runId}: ${report.movedBack.length} moved back, ${report.deleted.length} deleted, ${stuck} skipped`,
      );
      return stuck > 0 ? 2 : 0;
    }

    case "runs": {
      const { runsDir } = statePaths(config.stateDir);
      let names: string[] = [];
      try {
        names = (await readdir(runsDir, { withFileTypes: true }))
          .filter((e) => e.isDirectory() && RUN_ID_PATTERN.test(e.name))
          .map((e) => e.name)
          .sort();
      } catch {
        console.log(`no runs yet (${runsDir} does not exist)`);
        return 0;
      }
      if (args.flags.has("prune")) {
        const pruned = await pruneRuns(config, log);
        console.log(`pruned ${pruned.length} run(s), keeping the last ${config.keepRuns}`);
        return 0;
      }
      console.log(names.length > 0 ? names.join("\n") : "no runs yet");
      return 0;
    }

    case "status": {
      const client = clientFor(config);
      const index = await loadIndex(config.stateDir);
      const reachable = await client.reachable();
      console.log(
        [
          `config:        ${path}`,
          `library roots: ${config.libraryRoots.join(", ")}`,
          `downloads:     ${config.downloadsRoot}`,
          `state dir:     ${config.stateDir}`,
          `server:        ${config.server.url} (${reachable ? "reachable" : "UNREACHABLE"})`,
          `device id:     ${config.deviceId}`,
          `protection:    ${config.server.protectionBypass.length > 0 ? "bypass header set" : "none"}`,
          `serve on:      http://${config.serve.host}:${config.serve.port} (home LAN)`,
          `daemon rescan: ${config.daemon.rescanMinutes > 0 ? `${config.daemon.rescanMinutes} min` : "disabled"}`,
          `index:         ${index ? `${index.entries.length} episode(s), built ${new Date(index.builtAt).toISOString()}` : "not built yet (run scan)"}`,
          `tmdb key:      ${config.tmdbApiKey.length > 0 ? "set" : "not set (tmdb mode disabled)"}`,
          `claude:        ${config.claudePath}`,
          `keep runs:     ${config.keepRuns}`,
        ].join("\n"),
      );
      return 0;
    }

    case "devices": {
      const client = clientFor(config);
      const revoke = str(args.flags, "revoke");
      if (revoke !== undefined) {
        if (revoke === config.deviceId) {
          console.error(
            `refusing to revoke this agent's own credential (${revoke}) - ` +
              `it is what authorises the revocation`,
          );
          return 1;
        }
        try {
          await client.revokeDevice(revoke);
          console.log(`revoked ${revoke}. Its token no longer works; every other device is unaffected.`);
          return 0;
        } catch (e) {
          console.error(`could not revoke ${revoke}: ${(e as Error).message}`);
          return 1;
        }
      }

      const { devices } = await client.listDevices();
      const when = (ms: number | null) => (ms === null ? "never" : new Date(ms).toISOString());
      console.log(
        devices
          .map(
            (d) =>
              `${d.id.padEnd(16)} ${d.role.padEnd(7)} last seen ${when(d.lastSeenAt)}` +
              (d.revokedAt !== null ? `  REVOKED ${when(d.revokedAt)}` : ""),
          )
          .join("\n") || "no devices enrolled",
      );
      return 0;
    }

    case "enroll": {
      // The code, not a token: the device turns it into its own credential, so no
      // plaintext secret is ever read off this screen and typed into a phone.
      const client = clientFor(config);
      const name = str(args.flags, "name") ?? "";
      try {
        const minted = await client.mintEnrollCode(name ? { name } : {});
        const minutes = Math.round((minted.expiresAt - Date.now()) / 60_000);
        console.log(
          [
            "",
            `  enrollment code:  ${minted.display}`,
            "",
            `  valid for ${minutes} minute(s), single use, role "${minted.role}".`,
            "  In the ferry app: Settings -> Enroll this device, enter the server URL",
            "  and this code. The app picks its own device id and keeps its own token.",
            "",
          ].join("\n"),
        );
        return 0;
      } catch (e) {
        console.error(`could not mint an enrollment code: ${(e as Error).message}`);
        return 1;
      }
    }

    default:
      console.error(`unknown command: ${args.command}\n\n${USAGE}`);
      return 1;
  }
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (e) {
    console.error(`ferry-agent failed: ${(e as Error).message}`);
    if (process.env.FERRY_DEBUG) console.error((e as Error).stack);
    process.exitCode = 1;
  }
}
