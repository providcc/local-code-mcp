import fs from "node:fs";
import { pathToFileURL } from "node:url";
import type { Diagnostic } from "vscode-languageserver-protocol";
import type { ToolUseContext } from "../../context/runtime.js";
import { resolveLspTarget } from "../../lsp/servers.js";
import { decodeText, looksBinary } from "../../utils/file.js";
import { buildChildEnv } from "../../utils/shell.js";

const MAX_FILES_PER_EDIT = 5;
const MAX_DIAGNOSTICS_PER_FILE = 15;
const ACTIVE_EDIT_WAIT_MS = 800;
const TOTAL_EDIT_WAIT_BUDGET_MS = 1_200;

const SEVERITY_LABELS: Record<number, string> = {
  1: "error",
  2: "warning",
  3: "info",
  4: "hint",
};

export function formatDiagnosticLine(file: string, diag: Diagnostic): string {
  const line = (diag.range?.start?.line ?? 0) + 1;
  const col = (diag.range?.start?.character ?? 0) + 1;
  const severity = SEVERITY_LABELS[diag.severity ?? 1] ?? "error";
  const source = diag.source ? ` (${diag.source}${diag.code !== undefined ? ` ${diag.code}` : ""})` : "";
  const rawMsg = typeof diag.message === "string" ? diag.message : diag.message.value;
  const msg = rawMsg.replace(/\s+/g, " ").trim();
  return `- ${file}:${line}:${col} [${severity}] ${msg}${source}`;
}

/**
 * Collects LSP diagnostics for edited files only when a language server session
 * is already active for that workspace, avoiding cold-start latency on edits.
 */
export async function collectActiveEditDiagnostics(
  filePaths: string[],
  ctx: ToolUseContext
): Promise<string> {
  if (!ctx.isToolEnabled("lsp") || filePaths.length === 0) return "";
  const env = buildChildEnv();
  const lines: string[] = [];
  let totalDiagnostics = 0;
  const deadline = Date.now() + TOTAL_EDIT_WAIT_BUDGET_MS;

  for (const file of filePaths.slice(0, MAX_FILES_PER_EDIT)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      const target = resolveLspTarget(file, undefined, ctx.config.lspServers, ctx.policy, env);
      if (!ctx.lsp.hasActiveSession(target)) continue;
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size > ctx.config.maxReadBytes) continue;
      const buffer = fs.readFileSync(file);
      if (looksBinary(buffer)) continue;
      const text = decodeText(buffer);
      const uri = pathToFileURL(file).href;
      const diagnostics = await ctx.lsp.collectDiagnostics(target, uri, text, {
        onlyIfActive: true,
        waitMs: Math.min(ACTIVE_EDIT_WAIT_MS, remaining),
      });
      if (!diagnostics || diagnostics.length === 0) continue;
      const relevant = diagnostics.filter((d) => (d.severity ?? 1) <= 2);
      totalDiagnostics += relevant.length;
      for (const diag of relevant.slice(0, MAX_DIAGNOSTICS_PER_FILE)) {
        lines.push(formatDiagnosticLine(file, diag));
      }
      if (relevant.length > MAX_DIAGNOSTICS_PER_FILE) {
        lines.push(`- ... ${relevant.length - MAX_DIAGNOSTICS_PER_FILE} more diagnostic(s) in ${file}`);
      }
    } catch {
      // Never fail a completed file edit due to optional LSP diagnostics.
    }
  }

  if (totalDiagnostics === 0) return "";
  return `\nLSP diagnostics (${totalDiagnostics}):\n${lines.join("\n")}`;
}
