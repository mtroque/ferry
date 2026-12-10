/**
 * State-directory layout. Everything the agent writes that is not a final video, NFO
 * or artwork file lives here — outside the media library, always.
 *
 *   <state>/
 *     index.json          episode ID -> library path, built by `scan`
 *     probe-cache.json    ffprobe + episode-ID cache keyed by path/size/mtime
 *     logs/               one log per command invocation
 *     runs/<runId>/       log.txt, renames.csv, undo.json, plan.json, inventory.json
 *     scratch/<runId>/    candidate frames and whatever Claude is allowed to read
 */
import { homedir } from "node:os";
import { join } from "node:path";

export function defaultStateDir(): string {
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA;
    return local && local.length > 0 ? join(local, "ferry") : join(homedir(), "AppData", "Local", "ferry");
  }
  const xdg = process.env.XDG_DATA_HOME;
  return xdg && xdg.length > 0 ? join(xdg, "ferry") : join(homedir(), ".local", "share", "ferry");
}

export interface StatePaths {
  root: string;
  indexFile: string;
  probeCacheFile: string;
  onePacePendingFile: string;
  logsDir: string;
  runsDir: string;
  scratchDir: string;
}

export function statePaths(stateDir: string): StatePaths {
  return {
    root: stateDir,
    indexFile: join(stateDir, "index.json"),
    probeCacheFile: join(stateDir, "probe-cache.json"),
    onePacePendingFile: join(stateDir, "onepace-pending.json"),
    logsDir: join(stateDir, "logs"),
    runsDir: join(stateDir, "runs"),
    scratchDir: join(stateDir, "scratch"),
  };
}

export interface RunPaths {
  runId: string;
  dir: string;
  scratch: string;
  log: string;
  renames: string;
  undo: string;
  plan: string;
  inventory: string;
}

export function runPaths(stateDir: string, runId: string): RunPaths {
  const paths = statePaths(stateDir);
  const dir = join(paths.runsDir, runId);
  return {
    runId,
    dir,
    scratch: join(paths.scratchDir, runId),
    log: join(dir, "log.txt"),
    renames: join(dir, "renames.csv"),
    undo: join(dir, "undo.json"),
    plan: join(dir, "plan.json"),
    inventory: join(dir, "inventory.json"),
  };
}

/** `YYYYMMDD-HHMMSS` in local time — the run ID, and it sorts chronologically. */
export function formatRunId(date: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}` +
    `-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`
  );
}

export const RUN_ID_PATTERN = /^\d{8}-\d{6}$/;
