/**
 * `ferry-agent undo <run-id>` — reverse exactly one maintenance run.
 *
 * Undo is as conservative as the run that made the mess: it never overwrites. If an
 * original path is occupied now, the move is skipped and reported, because whatever is
 * sitting there was put there by something undo does not know about.
 */
import { mkdir, readFile, rm, rmdir } from "node:fs/promises";
import { dirname } from "node:path";
import { episodeIdOfFile } from "@ferry/shared";
import type { AgentConfig } from "./config.js";
import { exists } from "./fs-utils.js";
import type { Logger } from "./log.js";
import { RUN_ID_PATTERN, runPaths } from "./paths.js";
import { moveNeverOverwrite, type UndoManifest } from "./maintain/execute.js";

export interface UndoReport {
  runId: string;
  movedBack: { from: string; to: string }[];
  skippedMoves: { move: { from: string; to: string }; reason: string }[];
  deleted: string[];
  skippedDeletes: { path: string; reason: string }[];
  removedDirs: string[];
}

export async function loadManifest(config: AgentConfig, runId: string): Promise<UndoManifest> {
  if (!RUN_ID_PATTERN.test(runId)) {
    throw new Error(`"${runId}" is not a run id (expected YYYYMMDD-HHMMSS)`);
  }
  const run = runPaths(config.stateDir, runId);
  const text = await readFile(run.undo, "utf8").catch(() => {
    throw new Error(`no undo manifest for run ${runId} (looked for ${run.undo})`);
  });
  return JSON.parse(text) as UndoManifest;
}

export async function undoRun(config: AgentConfig, log: Logger, runId: string): Promise<UndoReport> {
  const manifest = await loadManifest(config, runId);
  const report: UndoReport = {
    runId,
    movedBack: [],
    skippedMoves: [],
    deleted: [],
    skippedDeletes: [],
    removedDirs: [],
  };

  log.section(`undo ${runId}`);
  log.info(`${manifest.moves.length} move(s), ${manifest.created.length} created file(s)`);

  // Created files first: removing the season.nfo and artwork before moving videos out
  // leaves the directory-removal step at the end able to succeed.
  for (const path of manifest.created) {
    if (!(await exists(path))) {
      report.skippedDeletes.push({ path, reason: "already gone" });
      log.warn(`not deleting ${path}: already gone`);
      continue;
    }
    await rm(path, { force: true });
    report.deleted.push(path);
    log.info(`deleted ${path}`);
  }

  // Moves in reverse order, so a run that moved A to B and then B to C unwinds cleanly.
  for (const move of [...manifest.moves].reverse()) {
    if (!(await exists(move.to))) {
      report.skippedMoves.push({ move, reason: "file is no longer at its new path" });
      log.warn(`not reversing ${move.to}: no longer there`);
      continue;
    }
    if (await exists(move.from)) {
      report.skippedMoves.push({ move, reason: "original path is occupied" });
      log.warn(`not reversing ${move.to} back to ${move.from}: original path is occupied`);
      continue;
    }
    try {
      // Recreate the original parent directory if a movie run cleaned up its torrent folder.
      await mkdir(dirname(move.from), { recursive: true });
      // Reuse moveNeverOverwrite so undoing across filesystems (e.g. library and
      // downloads on separate mounts) falls back to a hash-verified copy + unlink.
      const id = await episodeIdOfFile(move.to);
      await moveNeverOverwrite(move.to, move.from, id);
      report.movedBack.push({ from: move.to, to: move.from });
      log.info(`moved back ${move.to} to ${move.from}`);
    } catch (e) {
      report.skippedMoves.push({ move, reason: (e as Error).message });
      log.error(`could not reverse ${move.to}: ${(e as Error).message}`);
    }
  }

  // Directories the run created, deepest first, and only if empty.
  for (const dir of [...manifest.createdDirs].sort((a, b) => b.length - a.length)) {
    try {
      await rmdir(dir);
      report.removedDirs.push(dir);
      log.info(`removed empty directory ${dir}`);
    } catch {
      log.warn(`left ${dir} in place: not empty`);
    }
  }

  const stuck = report.skippedMoves.length + report.skippedDeletes.length;
  log.info(
    `undo finished: ${report.movedBack.length} moved back, ${report.deleted.length} deleted, ` +
      `${report.removedDirs.length} directories removed, ${stuck} skipped`,
  );
  if (report.skippedMoves.some((s) => s.reason === "original path is occupied")) {
    log.warn("some originals were occupied; those files are still in the library under their new names");
  }
  return report;
}
