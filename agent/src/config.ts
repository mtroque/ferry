/**
 * Agent config: one JSON file. The TMDB key and the server token live here rather than
 * in the environment, because a token in a shell profile is a token in a shell history.
 *
 * Override the location with FERRY_AGENT_CONFIG.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { parseToken } from "@ferry/shared";
import { defaultStateDir } from "./paths.js";
import type { QBittorrentConfig } from "./qbittorrent.js";

export interface AgentConfig {
  /** Library roots for episodic series (`<Show>/Season NN/...`). The first is the default target for new shows. */
  libraryRoots: string[];
  /**
   * Optional library roots for movies (`<Movie>.mkv`, `<Movie>/<Movie>.mkv`,
   * `<Franchise>/<Movie>.mkv`, or `<Franchise>/<Movie>/<Movie>.mkv`).
   * A root in `libraryRoots` whose folder name is `movies` is also scanned as movies.
   */
  movieRoots?: string[];
  /** Where finished torrents land. The only place `maintain` may take files from. */
  downloadsRoot: string;
  /** Logs, run manifests, scratch frames, caches. Never inside a library root. */
  stateDir: string;
  server: {
    /** The Vercel production URL, e.g. https://ferry-server.vercel.app. */
    url: string;
    /** `<deviceId>.<secret>`, from `provision-device.ts`. Never logged. */
    token: string;
    /**
     * Vercel Deployment Protection bypass secret. Empty when protection is off.
     * Sent as `x-vercel-protection-bypass` on every request when set.
     */
    protectionBypass: string;
  };
  /** Empty string disables TMDB mode. */
  tmdbApiKey: string;
  claudePath: string;
  ffprobePath: string;
  ffmpegPath: string;
  /** ImageMagick 7 ("magick") or 6 ("convert"). */
  magickPath: string;
  /**
   * TrueType font for artwork text. Empty means "discover one at render time"
   * (fc-match on Linux, a Windows system font on Windows) — ImageMagick has no usable
   * default font on NixOS, so this cannot be left to chance.
   */
  fontPath: string;
  serve: { host: string; port: number };
  /** How many run directories to keep in the state dir. */
  keepRuns: number;
  /**
   * This agent's device id. Derived from the server token, because the token's lookup
   * half *is* the device id - two places to keep in step would be one too many.
   */
  deviceId: string;
  daemon: {
    /** Minutes between automatic re-scans in `ferry-agent daemon`. 0 disables them. */
    rescanMinutes: number;
  };
  /** Optional qBittorrent Web UI settings used by `ferry-agent onepace next`. */
  qbittorrent: QBittorrentConfig;
}

export const VIDEO_EXTENSIONS = [".mkv", ".mp4", ".m4v", ".avi", ".webm", ".ts", ".mov"];

export const DEFAULT_CONFIG_PATHS = [
  process.env.FERRY_AGENT_CONFIG,
  process.platform === "win32"
    ? `${process.env.APPDATA ?? ""}\\ferry\\agent.json`
    : `${homedir()}/.config/ferry/agent.json`,
  "./agent.config.json",
].filter((p): p is string => typeof p === "string" && p.length > 1);

function expandHome(p: string): string {
  return p.startsWith("~") ? resolve(homedir(), p.slice(1).replace(/^[\\/]/, "")) : p;
}

function requireString(o: Record<string, unknown>, key: string, source: string): string {
  const value = o[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${source}: "${key}" must be a non-empty string`);
  }
  return value;
}

export function parseAgentConfig(raw: unknown, source: string): AgentConfig {
  if (typeof raw !== "object" || raw === null) throw new Error(`${source}: config must be a JSON object`);
  const o = raw as Record<string, unknown>;

  const roots = Array.isArray(o.libraryRoots) ? o.libraryRoots : [];
  if (roots.length === 0) throw new Error(`${source}: "libraryRoots" must be a non-empty array of paths`);
  const libraryRoots = roots.map((r, i) => {
    if (typeof r !== "string" || r.length === 0) throw new Error(`${source}: libraryRoots[${i}] must be a path`);
    return expandHome(r);
  });

  const rawMovieRoots = Array.isArray(o.movieRoots) ? o.movieRoots : [];
  const movieRoots = rawMovieRoots.map((r, i) => {
    if (typeof r !== "string" || r.length === 0) throw new Error(`${source}: movieRoots[${i}] must be a path`);
    return expandHome(r);
  });

  const downloadsRoot = expandHome(requireString(o, "downloadsRoot", source));
  const stateDir = expandHome(typeof o.stateDir === "string" && o.stateDir.length > 0 ? o.stateDir : defaultStateDir());

  // The whole log/undo/scratch design depends on this never being inside the library.
  for (const root of [...libraryRoots, ...movieRoots]) {
    const a = resolve(stateDir);
    const b = resolve(root);
    if (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) {
      throw new Error(
        `${source}: stateDir (${stateDir}) must not be inside a library root (${root}) ` +
          `— logs, manifests and scratch frames must never be written into the media tree`,
      );
    }
  }
  if (!isAbsolute(resolve(downloadsRoot))) throw new Error(`${source}: downloadsRoot must resolve to an absolute path`);

  const server = o.server;
  if (typeof server !== "object" || server === null) throw new Error(`${source}: "server" must be an object`);
  const s = server as Record<string, unknown>;
  const url = requireString(s, "url", `${source}.server`).replace(/\/+$/, "");
  const token = requireString(s, "token", `${source}.server`);

  // The device id is the token's own lookup half, so a mismatched pair is impossible
  // rather than merely discouraged. A token the server would reject outright is worth
  // catching here, where the error can name the file.
  const parsedToken = parseToken(token);
  if (!parsedToken) {
    throw new Error(
      `${source}.server.token must look like "<device-id>.<secret>" - ` +
        `create one with: bun run server/scripts/provision-device.ts --id pc-agent --role agent`,
    );
  }

  const serve = (typeof o.serve === "object" && o.serve !== null ? o.serve : {}) as Record<string, unknown>;
  const daemon = (typeof o.daemon === "object" && o.daemon !== null ? o.daemon : {}) as Record<string, unknown>;
  const qbit = (typeof o.qbittorrent === "object" && o.qbittorrent !== null ? o.qbittorrent : {}) as Record<
    string,
    unknown
  >;

  return {
    libraryRoots,
    movieRoots,
    downloadsRoot,
    stateDir,
    server: {
      url,
      token,
      protectionBypass: typeof s.protectionBypass === "string" ? s.protectionBypass.trim() : "",
    },
    tmdbApiKey: typeof o.tmdbApiKey === "string" ? o.tmdbApiKey : "",
    claudePath: typeof o.claudePath === "string" && o.claudePath.length > 0 ? o.claudePath : "claude",
    ffprobePath: typeof o.ffprobePath === "string" && o.ffprobePath.length > 0 ? o.ffprobePath : "ffprobe",
    ffmpegPath: typeof o.ffmpegPath === "string" && o.ffmpegPath.length > 0 ? o.ffmpegPath : "ffmpeg",
    magickPath: typeof o.magickPath === "string" && o.magickPath.length > 0 ? o.magickPath : "magick",
    fontPath: typeof o.fontPath === "string" ? o.fontPath : "",
    serve: {
      host: typeof serve.host === "string" && serve.host.length > 0 ? serve.host : "0.0.0.0",
      port: typeof serve.port === "number" && Number.isInteger(serve.port) ? serve.port : 8788,
    },
    keepRuns: typeof o.keepRuns === "number" && Number.isInteger(o.keepRuns) && o.keepRuns > 0 ? o.keepRuns : 30,
    deviceId: parsedToken.deviceId,
    daemon: {
      rescanMinutes:
        typeof daemon.rescanMinutes === "number" && Number.isInteger(daemon.rescanMinutes) && daemon.rescanMinutes >= 0
          ? daemon.rescanMinutes
          : 180,
    },
    qbittorrent: {
      url:
        typeof qbit.url === "string" && qbit.url.trim().length > 0
          ? qbit.url.trim().replace(/\/+$/, "")
          : "http://127.0.0.1:8080",
      username: typeof qbit.username === "string" ? qbit.username : "",
      password: typeof qbit.password === "string" ? qbit.password : "",
      category:
        typeof qbit.category === "string" && qbit.category.trim().length > 0 ? qbit.category.trim() : "one-pace",
      savePath: typeof qbit.savePath === "string" && qbit.savePath.trim().length > 0 ? expandHome(qbit.savePath.trim()) : "",
    },
  };
}

export function loadAgentConfig(explicitPath?: string): { config: AgentConfig; path: string } {
  const candidates = explicitPath ? [explicitPath] : DEFAULT_CONFIG_PATHS;
  for (const path of candidates) {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    return { config: parseAgentConfig(JSON.parse(text), path), path };
  }
  throw new Error(
    `no agent config found (looked at: ${candidates.join(", ")}). ` +
      `Copy agent/config.example.json and set FERRY_AGENT_CONFIG.`,
  );
}
