/**
 * Step 2 of maintenance: ask Claude Code for a plan.
 *
 * The invocation is the safety boundary:
 *
 *   --tools Read          only built-in tool available: no Write, Edit or Bash
 *   --permission-mode dontAsk   nothing to approve, because nothing can be approved
 *   cwd = the run's scratch dir, --add-dir the same
 *   --output-format json  machine-readable envelope
 *   --json-schema         structured-output validation by the CLI itself
 *
 * `claude -p` uses the logged-in subscription. No API key is read or passed.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { PLAN_JSON_SCHEMA, type Inventory, type PlanViolation } from "@ferry/shared";
import type { AgentConfig } from "../config.js";
import { run } from "../ffprobe.js";
import type { Logger } from "../log.js";
import type { RunPaths } from "../paths.js";

/** Where the prompt templates live: agent/claude/ next to this source tree. */
export function templatesDir(): string {
  return join(import.meta.dir, "..", "..", "claude");
}

export interface PromptTemplates {
  core: string;
  mode: string;
}

export async function loadPromptTemplates(mode: "local" | "tmdb", dir = templatesDir()): Promise<PromptTemplates> {
  const [core, modeText] = await Promise.all([
    readFile(join(dir, "core.md"), "utf8"),
    readFile(join(dir, `${mode}.md`), "utf8"),
  ]);
  return { core, mode: modeText };
}

export function buildPrompt(
  templates: PromptTemplates,
  inventory: Inventory,
  opts: { retryErrors?: PlanViolation[]; includeSchema: boolean } = { includeSchema: false },
): string {
  const substitutions: Record<string, string> = {
    RUN_ID: inventory.runId,
    SHOW: inventory.show.name,
    MODE: inventory.mode,
    EXISTING_SEASONS:
      inventory.show.existingSeasons.length > 0 ? inventory.show.existingSeasons.join(", ") : "none",
    NEXT_SEASON: String(
      (inventory.show.existingSeasons.length > 0 ? Math.max(...inventory.show.existingSeasons) : 0) + 1,
    ),
    RULES: inventory.rules ?? "(no extra rules for this run)",
    KNOWN_NAMES: inventory.knownNames.map((n) => `- ${n}`).join("\n"),
    FILE_COUNT: String(inventory.files.length),
    TMDB_PRESENT: inventory.tmdb === undefined ? "no" : "yes",
  };

  const fill = (text: string) =>
    text.replace(/\{\{(\w+)\}\}/g, (match, key: string) => substitutions[key] ?? match);

  const parts = [fill(templates.core), fill(templates.mode)];

  if (opts.includeSchema) {
    parts.push(
      [
        "## Output format",
        "",
        "Reply with exactly one fenced JSON block and no other text. It must validate",
        "against this JSON Schema:",
        "",
        "```json",
        JSON.stringify(PLAN_JSON_SCHEMA, null, 2),
        "```",
      ].join("\n"),
    );
  }

  if (opts.retryErrors && opts.retryErrors.length > 0) {
    parts.push(
      [
        "## Your previous plan was rejected",
        "",
        "The validator found these violations. Nothing was changed on disk. Fix every one",
        "of them and return a complete plan again — do not return a patch:",
        "",
        ...opts.retryErrors.map((v) => `- **${v.rule}**${v.path ? ` (${v.path})` : ""}: ${v.detail}`),
      ].join("\n"),
    );
  }

  return parts.join("\n\n");
}

/** Does the installed CLI support structured output? Checked, not assumed. */
export async function claudeSupportsJsonSchema(claudePath: string): Promise<boolean> {
  try {
    const result = await run([claudePath, "--help"], { timeoutMs: 30_000 });
    return result.code === 0 && result.stdout.includes("--json-schema");
  } catch {
    return false;
  }
}

/**
 * Pull the plan object out of whatever the CLI returned.
 *
 * Handles, in order of preference: a structured-output field on the envelope, a
 * `result` string that is itself JSON, a fenced ```json block inside `result`, and
 * finally a bare fenced block in plain-text output.
 */
export function extractPlan(stdout: string): { value: unknown; via: string } {
  const text = stdout.trim();

  let envelope: any;
  try {
    envelope = JSON.parse(text);
  } catch {
    const fenced = extractFencedJson(text);
    if (fenced !== null) return { value: fenced, via: "fenced block in plain text" };
    throw new Error("claude produced neither a JSON envelope nor a fenced JSON block");
  }

  if (envelope && typeof envelope === "object") {
    for (const key of ["structured_output", "structuredOutput", "structured_result"]) {
      const candidate = envelope[key];
      if (candidate && typeof candidate === "object") return { value: candidate, via: `envelope.${key}` };
    }
    if (envelope.is_error === true || envelope.subtype === "error_during_execution") {
      throw new Error(`claude reported an error: ${JSON.stringify(envelope.result ?? envelope).slice(0, 400)}`);
    }
    const result = envelope.result ?? envelope.text ?? envelope.content;
    if (typeof result === "string") {
      const direct = tryParse(result);
      if (direct !== undefined) return { value: direct, via: "envelope.result (JSON string)" };
      const fenced = extractFencedJson(result);
      if (fenced !== null) return { value: fenced, via: "fenced block in envelope.result" };
    }
    if (result && typeof result === "object") return { value: result, via: "envelope.result (object)" };
    // A plan-shaped envelope: the CLI returned the structured object at the top level.
    if (("episodes" in envelope || "movies" in envelope) && "skipped" in envelope) {
      return { value: envelope, via: "envelope (plan at top level)" };
    }
  }

  throw new Error("claude's JSON envelope contained no plan");
}

function tryParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function extractFencedJson(text: string): unknown | null {
  const blocks = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)].map((m) => m[1]!);
  if (blocks.length === 0) return null;
  if (blocks.length > 1) throw new Error(`expected exactly one fenced JSON block, found ${blocks.length}`);
  const parsed = tryParse(blocks[0]!);
  if (parsed === undefined) throw new Error("the fenced block is not valid JSON");
  return parsed;
}

export interface PlanRequest {
  config: AgentConfig;
  log: Logger;
  run: RunPaths;
  inventory: Inventory;
  retryErrors?: PlanViolation[];
}

export async function requestPlan(req: PlanRequest): Promise<{ value: unknown; raw: string }> {
  const { config, log, inventory } = req;
  const supportsSchema = await claudeSupportsJsonSchema(config.claudePath);
  const templates = await loadPromptTemplates(inventory.mode);
  const prompt = buildPrompt(templates, inventory, {
    includeSchema: !supportsSchema,
    ...(req.retryErrors ? { retryErrors: req.retryErrors } : {}),
  });

  const args = [
    config.claudePath,
    "-p",
    prompt,
    "--output-format", "json",
    // Read is the only tool. Claude physically cannot move, delete or write a file.
    "--tools", "Read",
    "--permission-mode", "dontAsk",
    "--add-dir", req.run.scratch,
  ];
  if (supportsSchema) args.push("--json-schema", JSON.stringify(PLAN_JSON_SCHEMA));

  log.info(
    `calling claude (${supportsSchema ? "--json-schema" : "fenced-JSON fallback"}), ` +
      `cwd=${req.run.scratch}, tools=Read, prompt=${prompt.length} chars`,
  );

  const result = await run(args, { cwd: req.run.scratch, timeoutMs: 15 * 60_000 });
  if (result.code !== 0) {
    throw new Error(
      `claude exited ${result.code}: ${(result.stderr || result.stdout).trim().slice(0, 500)}`,
    );
  }

  const { value, via } = extractPlan(result.stdout);
  log.info(`claude returned a plan via ${via}`);
  return { value, raw: result.stdout };
}
