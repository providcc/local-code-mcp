import fs from "node:fs";
import path from "node:path";
import { redactSecrets } from "./text.js";

const SENSITIVE_KEYS = new Set([
  "Content",
  "TargetContent",
  "ReplacementContent",
  "ReplacementChunks",
  "Patch",
  "Code",
  "CommandLine",
  "Input",
]);

function sanitizeValue(key: string, value: unknown): unknown {
  if (SENSITIVE_KEYS.has(key)) {
    if (typeof value === "string") return `[${value.length} chars]`;
  }
  if (key === "Env" && value && typeof value === "object" && !Array.isArray(value)) {
    const keys = Object.keys(value as Record<string, unknown>);
    return `[${keys.length} env var(s): ${keys.join(", ")}]`;
  }
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (typeof item === "string") return redactSecrets(item);
      if (item && typeof item === "object") {
        return Object.fromEntries(
          Object.entries(item as Record<string, unknown>).map(([k, v]) => [k, sanitizeValue(k, v)])
        );
      }
      return item;
    });
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = sanitizeValue(k, v);
    return out;
  }
  return value;
}

/** Optional JSONL audit trail. Off by default; enabled with --audit-log. */
export class AuditLog {
  private readonly filePath?: string;

  constructor(filePath?: string) {
    this.filePath = filePath;
    if (this.filePath) fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
  }

  record(tool: string, args: unknown, outcome: { ok: boolean; durationMs: number; error?: string }): void {
    if (!this.filePath) return;
    const sanitizedArgs =
      args && typeof args === "object"
        ? Object.fromEntries(
            Object.entries(args as Record<string, unknown>).map(([k, v]) => [k, sanitizeValue(k, v)])
          )
        : args;
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      event: "tool_call",
      pid: process.pid,
      tool,
      args: sanitizedArgs,
      ok: outcome.ok,
      durationMs: outcome.durationMs,
      ...(outcome.error ? { error: redactSecrets(outcome.error) } : {}),
    });
    try {
      fs.appendFileSync(this.filePath, `${line}\n`, { mode: 0o600 });
    } catch {
      // Never crash a tool call because audit logging failed.
    }
  }
}
