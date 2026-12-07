/**
 * CRC32 (IEEE 802.3, the one fan release groups put in brackets).
 *
 * Streaming rather than whole-file, because this runs over a downloads folder that can
 * be tens of gigabytes.
 */
import { createReadStream } from "node:fs";

const TABLE = (() => {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c;
  }
  return table;
})();

export function crc32Update(chunk: Uint8Array, previous = 0): number {
  let crc = ~previous;
  for (const byte of chunk) crc = TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return ~crc >>> 0;
}

export function crc32OfBytes(bytes: Uint8Array): number {
  return crc32Update(bytes, 0);
}

export function crc32Hex(value: number): string {
  return (value >>> 0).toString(16).toUpperCase().padStart(8, "0");
}

export async function crc32OfFile(path: string): Promise<string> {
  let crc = 0;
  await new Promise<void>((done, fail) => {
    const stream = createReadStream(path, { highWaterMark: 1024 * 1024 });
    stream.on("data", (chunk) => {
      crc = crc32Update(chunk as Buffer, crc);
    });
    stream.on("end", () => done());
    stream.on("error", fail);
  });
  return crc32Hex(crc);
}

/**
 * The CRC32 a release group put in the filename, if any.
 *
 * Matches `[8A2F19C3]` and `(8A2F19C3)`, and a bare 8-hex token only when it is
 * delimited — an 8-hex run inside a longer word is far more likely to be part of a
 * hash than a CRC.
 */
export function crcFromFilename(name: string): string | null {
  const bracketed = /[\[(]([0-9A-Fa-f]{8})[\])]/.exec(name);
  if (bracketed) return bracketed[1]!.toUpperCase();
  const bare = /(?:^|[\s._-])([0-9A-Fa-f]{8})(?=[\s._-]|\.[A-Za-z0-9]{2,4}$|$)/.exec(name);
  // A pure-digit token is a chapter range or a date, not a CRC.
  if (bare && /[A-Fa-f]/.test(bare[1]!)) return bare[1]!.toUpperCase();
  return null;
}
