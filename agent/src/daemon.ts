/**
 * `ferry-agent daemon` - serve plus periodic re-scans, in one process that starts on
 * login.
 *
 * Why this replaced "run `serve` as a service and remember to run `scan` by hand": the
 * two commands were always run together and the second was always the one forgotten.
 * A torrent that finished while the PC was off would sit unregistered until I noticed
 * the devices were not offering it, and the symptom ("the tablet cannot see season 5")
 * pointed nowhere near the cause.
 *
 * It is deliberately not a maintenance daemon. `maintain` moves files and is the one
 * command with a model in the loop, so it stays explicitly triggered - this process
 * only ever *reads* the library and pushes what it finds. The worst a bug here can do
 * is register an episode twice.
 */
import type { AgentConfig } from "./config.js";
import type { Logger } from "./log.js";
import { processPendingOnePaceJobs } from "./onepace-next.js";
import { clientFor, scan } from "./scan.js";
import { startServer, waitForSignal } from "./serve.js";

export interface DaemonOptions {
  config: AgentConfig;
  log: Logger;
  /** Override the configured interval, in minutes. 0 disables re-scanning. */
  rescanMinutes?: number;
  /** How often to check pending `onepace next --background` jobs, in seconds (default 30). */
  onePacePollSeconds?: number;
  /** Run one cycle and return, instead of looping. For tests. */
  once?: boolean;
}

/**
 * Re-scan and push, swallowing failures.
 *
 * A daemon tick must never take the file server down with it: the PC being online with
 * a reachable library is the useful half, and the server being briefly unreachable is
 * the normal case this whole system is designed around.
 */
export async function rescanOnce(options: DaemonOptions): Promise<boolean> {
  const { config, log } = options;
  try {
    const result = await scan(config, log, { register: true, probe: true });
    log.info(
      `daemon: re-scan found ${result.index.entries.length} episode(s); ` +
        `registered ${result.registered?.upserted ?? 0}, ` +
        `uploaded ${result.artwork?.uploaded ?? 0} artwork blob(s)`,
    );
    return true;
  } catch (e) {
    log.warn(`daemon: re-scan failed, will try again next cycle: ${(e as Error).message}`);
    return false;
  }
}

export async function daemon(options: DaemonOptions): Promise<void> {
  const { config, log } = options;
  const minutes = options.rescanMinutes ?? config.daemon.rescanMinutes;

  log.section("daemon");
  const handle = await startServer(config, log);

  const client = clientFor(config);
  log.info(`server: ${config.server.url} (${(await client.reachable()) ? "reachable" : "unreachable"})`);
  log.info(
    minutes > 0
      ? `re-scanning every ${minutes} minute(s)`
      : "automatic re-scans disabled (daemon.rescanMinutes = 0)",
  );

  let rescanBusy = false;
  const runRescan = async () => {
    if (rescanBusy) return;
    rescanBusy = true;
    try {
      await rescanOnce(options);
    } finally {
      rescanBusy = false;
    }
  };

  // One scan at startup: the library has usually changed since the machine was last on,
  // which is exactly the case the daemon exists to cover.
  await runRescan();

  let onePaceBusy = false;
  const checkOnePace = async () => {
    if (onePaceBusy) return;
    onePaceBusy = true;
    try {
      await processPendingOnePaceJobs({ config, log });
    } catch (e) {
      log.warn(`daemon: pending One Pace check failed, will retry: ${(e as Error).message}`);
    } finally {
      onePaceBusy = false;
    }
  };

  await checkOnePace();

  if (options.once) {
    handle.stop();
    return;
  }

  const timer =
    minutes > 0
      ? setInterval(() => {
          void runRescan();
        }, minutes * 60_000)
      : undefined;

  const onePaceSeconds = options.onePacePollSeconds ?? 30;
  const onePaceTimer =
    onePaceSeconds > 0
      ? setInterval(() => {
          void checkOnePace();
        }, onePaceSeconds * 1_000)
      : undefined;

  await waitForSignal(log, () => {
    if (timer) clearInterval(timer);
    if (onePaceTimer) clearInterval(onePaceTimer);
    handle.stop();
  });
}
