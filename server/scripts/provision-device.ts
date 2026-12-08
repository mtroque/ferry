#!/usr/bin/env bun
/**
 * Create a device credential directly in the database, and print the token once.
 *
 *   bun run server/scripts/provision-device.ts --id pc-agent --role agent --name "desktop"
 *
 * This is the bootstrap path, and the only one: the first credential cannot be created
 * by enrollment, because minting an enrollment code itself needs an `agent` credential.
 * Everything after the agent — the phone, the tablet — is enrolled with a one-time code
 * instead, so no plaintext token is ever typed into a device.
 *
 * The token is printed exactly once and only its sha256 is stored. Losing it means
 * revoking the device and provisioning a new one, which is the correct trade.
 */
import { isDeviceId, isDeviceRole, type DeviceRole } from "../src/shared.js";
import { mintCredential } from "../src/auth.js";
import { configFromEnv } from "../src/config.js";
import { openStore } from "../src/storage/index.js";

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = process.argv[index + 1];
  return value !== undefined && !value.startsWith("--") ? value : undefined;
}

const id = flag("id");
const roleText = flag("role") ?? "device";
const name = flag("name") ?? id ?? "";

if (!isDeviceId(id)) {
  console.error(
    "usage: provision-device.ts --id <device-id> [--role device|agent] [--name <label>]\n" +
      "  device id: 3-32 chars of a-z, 0-9 and dashes, e.g. pc-agent, ferry-phone",
  );
  process.exit(1);
}
if (!isDeviceRole(roleText)) {
  console.error(`--role must be "device" or "agent"`);
  process.exit(1);
}
const role: DeviceRole = roleText;

const config = configFromEnv(process.env);
const store = await openStore(config.storage);

try {
  // The schema has to exist before a device row can; running it here means one command
  // provisions a brand-new database.
  await store.migrate();

  const credential = mintCredential(id);
  const device = await store.createDevice({
    id,
    name,
    role,
    tokenHash: credential.tokenHash,
    now: Date.now(),
  });

  console.log(
    [
      `storage: ${store.kind}`,
      `created: ${device.id} (role ${device.role}${device.name ? `, "${device.name}"` : ""})`,
      "",
      "token (shown once, store it in the device's config — never in git):",
      "",
      `  ${credential.token}`,
      "",
    ].join("\n"),
  );
} catch (e) {
  console.error(`provisioning failed: ${(e as Error).message}`);
  process.exit(1);
} finally {
  await store.close();
}
