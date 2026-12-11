/**
 * Logging. Every command writes a transcript into the state directory as well as to
 * the terminal, because `maintain` is usually triggered by a torrent client's
 * on-completion hook and nobody is watching the terminal when it runs.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export class Logger {
  private readonly lines: string[] = [];

  constructor(
    private readonly file: string | null,
    private readonly echo = true,
    /**
     * Cap in-memory transcript retention so long-running processes (`daemon`, `serve`)
     * don't grow unboundedly over weeks while short-lived runs (`maintain`) keep full
     * transcripts.
     */
    private readonly maxLines = 10_000,
  ) {
    if (file) mkdirSync(dirname(file), { recursive: true });
  }

  private write(level: string, message: string): void {
    const line = `${new Date().toISOString()} ${level} ${message}`;
    if (this.maxLines > 0) {
      if (this.lines.length >= this.maxLines) this.lines.shift();
      this.lines.push(line);
    }
    if (this.echo) {
      if (level === "ERROR" || level === "WARN") console.error(line);
      else console.log(line);
    }
    if (this.file) {
      try {
        appendFileSync(this.file, `${line}\n`);
      } catch {
        // A log write failing must never be the reason a run dies.
      }
    }
  }

  info(message: string): void {
    this.write("INFO ", message);
  }
  warn(message: string): void {
    this.write("WARN ", message);
  }
  error(message: string): void {
    this.write("ERROR", message);
  }
  /** Section heading, to keep log.txt skimmable. */
  section(title: string): void {
    this.write("INFO ", `== ${title} ==`);
  }

  transcript(): string {
    return `${this.lines.join("\n")}\n`;
  }
}
