/**
 * Small filesystem helpers shared across the agent.
 *
 * State files (`index.json`, `probe-cache.json`, `onepace-pending.json`, artwork cache)
 * are written via temp-file + atomic rename so a crash or concurrent reader (such as
 * `ServeIndex.reloadIfChanged()`) never sees a half-written JSON file.
 */
import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export const toPosix = (p: string): string => p.replace(/\\/g, "/");

export async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

export async function atomicWriteFile(path: string, contents: string | Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    await writeFile(tmp, contents);
    await rename(tmp, path);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
}

export async function atomicWriteJson(path: string, value: unknown, space = 0): Promise<void> {
  const body = space > 0 ? `${JSON.stringify(value, null, space)}\n` : JSON.stringify(value);
  await atomicWriteFile(path, body);
}
