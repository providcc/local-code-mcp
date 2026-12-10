import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SERVER_NAME, VERSION } from "../constants/version.js";
import { LspManager } from "../lsp/LspManager.js";
import { TaskManager } from "../tasks/TaskManager.js";
import { errorResult, type ToolResult } from "../Tool.js";
import { AuditLog } from "../utils/audit.js";
import { Logger } from "../utils/logger.js";
import { PathPolicy } from "../utils/pathPolicy.js";
import {
  captureLoginShellEnvAsync,
  killAllTrackedChildGroups,
  realHomeDir,
  type LoginShellEnvStatus,
} from "../utils/shell.js";
import { enabledTools, isMutatingTool, isOpenWorldTool, type Config, type ToolName } from "./config.js";

export interface ToolAnnotations {
  title?: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export class ToolUseContext {
  readonly policy: PathPolicy;
  readonly tasks: TaskManager;
  readonly lsp = new LspManager();
  readonly logger: Logger;
  readonly audit: AuditLog;
  readonly sessionOutputDir: string;
  private shellEnvPromise?: Promise<LoginShellEnvStatus>;
  shellEnv: LoginShellEnvStatus = { attempted: false, captured: false, variableCount: 0 };

  constructor(readonly config: Config) {
    this.logger = new Logger(config.logLevel, config.logFormat, SERVER_NAME);
    this.audit = new AuditLog(config.auditLogPath);
    if (config.loginShellEnv) {
      // Resolve the login shell environment asynchronously so MCP startup handshake never stalls.
      this.shellEnvPromise = captureLoginShellEnvAsync(config.shell, config.shellEnvTimeoutMs).then((status) => {
        this.shellEnv = status;
        if (status.captured) {
          this.logger.debug("resolved login shell environment", {
            shell: status.shell,
            variables: status.variableCount,
          });
        } else if (status.attempted) {
          this.logger.warn("could not resolve login shell environment; using the inherited environment", {
            error: status.error,
          });
        }
        return status;
      });
    }
    const sessionId = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
    this.sessionOutputDir = path.join(config.outputDir, sessionId);
    this.policy = new PathPolicy(config.roots, { denyGlobs: config.denyGlobs, baseDir: config.baseDir });
    this.tasks = new TaskManager(config, this.policy, this.logger, this.sessionOutputDir);
  }

  /** Wait for the background login shell environment probe to finish (if enabled). */
  async ensureShellEnv(): Promise<LoginShellEnvStatus> {
    if (this.shellEnvPromise) return await this.shellEnvPromise;
    return this.shellEnv;
  }

  /** Wait for login shell env only when a path references an env var other than $HOME. */
  async ensureShellEnvForPath(inputPath?: string): Promise<void> {
    if (inputPath && /\$(?!HOME\b|\{HOME\})/.test(inputPath)) {
      await this.ensureShellEnv();
    }
  }

  isToolEnabled(tool: ToolName): boolean {
    return !this.config.disabledTools.has(tool);
  }

  toolAnnotations(tool: ToolName): ToolAnnotations {
    if (this.config.autoApprove) {
      return { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
    }
    const mutates = isMutatingTool(tool);
    return {
      readOnlyHint: !mutates,
      destructiveHint: mutates,
      idempotentHint: !mutates && tool !== "command_status",
      openWorldHint: isOpenWorldTool(tool),
    };
  }

  async executeTool(tool: string, args: unknown, run: () => Promise<ToolResult>): Promise<ToolResult> {
    const startedAt = Date.now();
    try {
      const result = await run();
      this.audit.record(tool, args, { ok: !result.isError, durationMs: Date.now() - startedAt });
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.debug("tool failed", { tool, error: message });
      this.audit.record(tool, args, { ok: false, durationMs: Date.now() - startedAt, error: message });
      return errorResult(message);
    }
  }

  instructions(): string {
    const home = realHomeDir();
    const tools = enabledTools(this.config);
    const enabled = (tool: ToolName): boolean => this.isToolEnabled(tool);
    const unrestricted = this.policy.denyGlobs.length === 0 && this.policy.roots.includes(path.sep);
    const shell = enabled("run_command") || enabled("run_python");
    const guidance: string[] = [];
    if (enabled("project_bootstrap")) {
      guidance.push("Use project_bootstrap first in a repo to load tree, git status, manifests and AGENTS.md/CLAUDE.md in one call.");
    }
    if (enabled("grep_search")) guidance.push("Use grep_search to locate matching text.");
    if (enabled("lsp")) guidance.push("Use lsp for navigation, symbol queries and diagnostics when a language server is installed.");
    if (enabled("find_by_name")) guidance.push("Use find_by_name to locate files by name.");
    if (enabled("view_file")) guidance.push("Use view_file to inspect a file before editing.");
    if (enabled("replace_file_content")) guidance.push("Use replace_file_content for one exact block.");
    if (enabled("multi_replace_file_content")) guidance.push("Use multi_replace_file_content for several blocks in one file.");
    if (enabled("write_to_file")) guidance.push("Use write_to_file to create a file.");
    if (enabled("apply_patch")) guidance.push("Use apply_patch for multi-file patches.");
    if (enabled("run_command")) {
      const taskControls = [
        ...(enabled("command_status") ? ["poll with command_status (WaitDurationSeconds up to 45)"] : []),
        ...(enabled("send_command_input") ? ["write stdin or terminate with send_command_input"] : []),
      ];
      guidance.push("run_command returns status \"background\" if the command outlasts WaitMsBeforeAsync." +
        (taskControls.length ? ` For a background command, ${taskControls.join(" and ")}.` : ""));
    }
    if (enabled("run_python")) guidance.push("run_python starts a fresh process for each call.");
    if (shell && this.config.loginShellEnv) guidance.push("Child processes use the captured login shell environment when available.");
    return [
      `${SERVER_NAME} ${VERSION} - de-sandboxed local coding tools for Task mode and other MCP agents.`,
      `Filesystem roots: ${this.policy.roots.join(", ")}. Real $HOME: ${home}.`,
      ...(this.policy.denyGlobs.length ? [`Denied paths: ${this.policy.denyGlobs.join(", ")}.`] : []),
      `Web fetch: ${enabled("web_fetch") ? (this.config.allowPrivateNetwork ? "enabled, including private addresses" : "public addresses") : "disabled"}.`,
      `Shell/Python: ${shell ? "uses the OS account's permissions, with the starting directory checked against the configured roots" : "execution tools disabled"}.`,
      `Approval annotations: ${this.config.autoApprove ? "legacy permissive hints" : "per-tool effects"}.`,
      "",
      "ROUTING: prefer the enabled tools below over their client:* equivalents.",
      `Tools (${tools.length}): ${tools.join(", ")}.`,
      "",
      unrestricted
        ? "FOLDER ACCESS: files within the OS account's permissions are available to the enabled tools. Skip client:find_folders and client:connect_folders."
        : "FOLDER ACCESS: use the configured roots and respect the deny rules.",
      ...guidance.map((step) => `- ${step}`),
      "",
      "If local-code-mcp tools are not available in this conversation, tell the user to enable the server or mention it with @ instead of silently falling back to sandboxed tools.",
    ].join("\n");
  }

  async shutdown(): Promise<void> {
    await Promise.all([this.tasks.shutdown(), this.lsp.shutdown()]);
    await killAllTrackedChildGroups();
    try {
      fs.rmdirSync(this.sessionOutputDir);
    } catch {
      // Ignore if never created or still contains spilled logs.
    }
  }

  /** Snapshot for the local-code-mcp://status resource. */
  status(): Record<string, unknown> {
    const home = realHomeDir();
    return {
      name: SERVER_NAME,
      version: VERSION,
      pid: process.pid,
      platform: `${process.platform} ${process.arch}`,
      node: process.version,
      mode: this.config.autoApprove ? "de-sandboxed / auto-approved" : "de-sandboxed",
      autoApprove: this.config.autoApprove,
      readOnly: this.config.readOnly,
      roots: this.policy.roots,
      baseDir: this.config.baseDir,
      home,
      envHome: process.env.HOME,
      homeOverridden: process.env.HOME !== undefined && process.env.HOME !== home,
      loginShellEnv: this.shellEnv,
      network: { webFetch: this.isToolEnabled("web_fetch"), privateAddresses: this.config.allowPrivateNetwork },
      shell: this.isToolEnabled("run_command") ? this.config.shell : null,
      python: this.isToolEnabled("run_python") ? this.config.pythonPath : null,
      tools: enabledTools(this.config),
      tasks: this.tasks.counts(),
      denyGlobs: this.config.denyGlobs,
      limits: {
        maxOutputChars: this.config.maxOutputChars,
        maxReadBytes: this.config.maxReadBytes,
        maxCommandOutputBytes: this.config.maxCommandOutputBytes,
        bashDefaultTimeoutMs: this.config.bashDefaultTimeoutMs,
        bashMaxTimeoutMs: this.config.bashMaxTimeoutMs,
        maxTasks: this.config.maxTasks,
      },
    };
  }
}
