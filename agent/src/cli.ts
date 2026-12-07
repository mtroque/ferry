#!/usr/bin/env bun
/**
 * ferry-agent CLI.
 *
 *   scan                      walk the library, compute IDs, register with the server
 *   serve                     file server for the phone (Range support, /health)
 *   maintain --show <name>    the Claude Code maintenance pipeline
 *   cleanup                   delete fully watched seasons
 *   undo <run-id>             reverse one maintenance run
 *   runs                      list runs kept in the state directory
 *   status                    config, reachability and index summary
 *
 * Exit codes: 0 success, 1 unexpected error, 2 a validated abort (nothing changed).
 */
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { loadAgentConfig, type AgentConfig } from "./config.ts";
import { cleanup } from "./cleanup.ts";
import { Logger } from "./log.ts";
import { maintain, pruneRuns } from "./maintain/index.ts";
import { loadIndex } from "./library.ts";
import { RUN_ID_PATTERN, formatRunId, statePaths } from "./paths.ts";
import { scan } from "./scan.ts";
import { serve, AGENT_VERSION } from "./serve.ts";
import { FerryServerClient } from "./server-client.ts";
import { undoRun } from "./undo.ts";

const USAGE = `ferry-agent ${AGENT_VERSION}

  ferry-agent scan [--no-register] [--no-probe]
  ferry-agent serve
  ferry-agent maintain --show <name> [--downloads <dir>] [--rules <text>]
                       [--mode local|tmdb] [--no-register]
  ferry-agent cleanup [--show <name>] [--dry-run]
  ferry-agent undo <run-id>
  ferry-agent runs [--prune]
  ferry-agent status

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

export function parseArgs(argv: string[]): Args {
  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }
    const name = token.slice(2);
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

    case "maintain": {
      const show = str(args.flags, "show");
      if (!show) {
        console.error("maintain needs --show <name>");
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
      const client = new FerryServerClient(config.server.url, config.server.token);
      const index = await loadIndex(config.stateDir);
      const reachable = await client.reachable();
      console.log(
        [
          `config:        ${path}`,
          `library roots: ${config.libraryRoots.join(", ")}`,
          `downloads:     ${config.downloadsRoot}`,
          `state dir:     ${config.stateDir}`,
          `server:        ${config.server.url} (${reachable ? "reachable" : "UNREACHABLE"})`,
          `serve on:      http://${config.serve.host}:${config.serve.port}`,
          `index:         ${index ? `${index.entries.length} episode(s), built ${new Date(index.builtAt).toISOString()}` : "not built yet (run scan)"}`,
          `tmdb key:      ${config.tmdbApiKey.length > 0 ? "set" : "not set (tmdb mode disabled)"}`,
          `claude:        ${config.claudePath}`,
          `keep runs:     ${config.keepRuns}`,
        ].join("\n"),
      );
      return 0;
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
