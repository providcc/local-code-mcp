import fs from "node:fs";
import path from "node:path";
import { DEFAULT_LIMITS, SERVER_NAME, VERSION } from "../constants/version.js";
import { parseLspServers, type LspServer } from "../lsp/servers.js";
import { expandPathVariables } from "../utils/pathPolicy.js";
import { isLogLevel, type LogFormat, type LogLevel } from "../utils/logger.js";
import { realHomeDir } from "../utils/shell.js";

export const ALL_TOOLS = [
  "project_bootstrap",
  "list_dir",
  "view_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "apply_patch",
  "find_by_name",
  "grep_search",
  "lsp",
  "run_command",
  "command_status",
  "send_command_input",
  "run_python",
  "web_fetch",
] as const;

export type ToolName = (typeof ALL_TOOLS)[number];

/** Tools that change the filesystem or execute code. */
const MUTATING_TOOLS: ToolName[] = [
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "apply_patch",
  "lsp",
  "run_command",
  "send_command_input",
  "run_python",
];

/** Tools that require shell/code execution. */
const SHELL_TOOLS: ToolName[] = ["run_command", "send_command_input", "run_python", "lsp"];

export function isMutatingTool(tool: ToolName): boolean {
  return MUTATING_TOOLS.includes(tool);
}

export function isOpenWorldTool(tool: ToolName): boolean {
  return SHELL_TOOLS.includes(tool) || tool === "web_fetch";
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export interface Config {
  roots: string[];
  baseDir: string;
  readOnly: boolean;
  autoApprove: boolean;
  allowShell: boolean;
  allowNetwork: boolean;
  allowPrivateNetwork: boolean;
  loginShellEnv: boolean;
  shellEnvTimeoutMs: number;
  shell: string;
  pythonPath: string;
  bashDefaultTimeoutMs: number;
  bashMaxTimeoutMs: number;
  maxOutputChars: number;
  maxReadBytes: number;
  maxImageBytes: number;
  maxCommandOutputBytes: number;
  maxTasks: number;
  disabledTools: Set<ToolName>;
  lspServers: LspServer[];
  denyGlobs: string[];
  outputDir: string;
  auditLogPath?: string;
  logLevel: LogLevel;
  logFormat: LogFormat;
}

export function enabledTools(config: Config): ToolName[] {
  return ALL_TOOLS.filter((tool) => !config.disabledTools.has(tool));
}

function parseBoolean(name: string, value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === "") return fallback;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  throw new ConfigError(`Invalid boolean for ${name}: "${value}" (use true/false).`);
}

function parseInteger(
  name: string,
  value: string | number | undefined,
  min: number,
  max: number,
  fallback: number
): number {
  if (value === undefined) return fallback;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new ConfigError(`${name} must be between ${min} and ${max} (got ${value}).`);
    }
    return value;
  }
  if (value.trim() === "") return fallback;
  if (!/^-?\d+$/.test(value.trim())) throw new ConfigError(`Invalid integer for ${name}: "${value}".`);
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new ConfigError(`${name} must be between ${min} and ${max} (got ${parsed}).`);
  }
  return parsed;
}

function splitList(value: string | undefined, separator: string | RegExp): string[] {
  if (!value) return [];
  return value
    .split(separator)
    .map((part) => part.trim())
    .filter(Boolean);
}

function defaultShell(): string {
  if (process.platform === "win32") return process.env.ComSpec || "cmd.exe";
  if (process.platform === "darwin" && fs.existsSync("/bin/zsh")) return "/bin/zsh";
  if (fs.existsSync("/bin/bash")) return "/bin/bash";
  return "/bin/sh";
}

function defaultOutputDir(): string {
  const home = realHomeDir();
  const cacheBase =
    process.env.XDG_CACHE_HOME ||
    (process.platform === "darwin" ? path.join(home, "Library", "Caches") : path.join(home, ".cache"));
  return path.join(cacheBase, SERVER_NAME, "outputs");
}

function canonicalTool(name: string): ToolName {
  const match = ALL_TOOLS.find((tool) => tool.toLowerCase() === name.trim().toLowerCase());
  if (!match) throw new ConfigError(`Unknown tool "${name}". Valid tools: ${ALL_TOOLS.join(", ")}.`);
  return match;
}

function normalizeRoots(rawRoots: string[]): string[] {
  const inputs = rawRoots.length > 0 ? rawRoots : ["/"];
  const roots: string[] = [];
  for (const raw of inputs) {
    const expanded = expandPathVariables(raw);
    const candidate = path.resolve(expanded);
    if (!fs.existsSync(candidate)) throw new ConfigError(`Allowed root does not exist: ${candidate}`);
    const real = fs.realpathSync(candidate);
    if (!fs.statSync(real).isDirectory()) throw new ConfigError(`Allowed root is not a directory: ${real}`);
    if (!roots.includes(real)) roots.push(real);
  }
  return roots;
}

export function parseConfig(argv: string[], env: NodeJS.ProcessEnv = process.env): Config {
  const cliRoots: string[] = [];
  const cliDisabled: string[] = [];
  const cliDenyGlobs: string[] = [];

  let readOnlyFlag: boolean | undefined;
  let autoApproveFlag: boolean | undefined;
  let allowShellFlag: boolean | undefined;
  let allowNetworkFlag: boolean | undefined;
  let allowPrivateFlag: boolean | undefined;
  let loginShellEnvFlag: boolean | undefined;
  let shellEnvTimeoutFlag: string | undefined;
  let shellFlag: string | undefined;
  let pythonFlag: string | undefined;
  let timeoutFlag: string | undefined;
  let maxTimeoutFlag: string | undefined;
  let maxOutputFlag: string | undefined;
  let maxTasksFlag: string | undefined;
  let auditFlag: string | undefined;
  let logLevelFlag: string | undefined;
  let logFormatFlag: string | undefined;
  let outputDirFlag: string | undefined;

  const takeValue = (flag: string, inline: string | undefined, args: string[], cursor: { i: number }): string => {
    if (inline !== undefined) return inline;
    const next = args[cursor.i + 1];
    if (next === undefined) throw new ConfigError(`${flag} requires a value.`);
    cursor.i += 1;
    return next;
  };

  const cursor = { i: 0 };
  while (cursor.i < argv.length) {
    const arg = argv[cursor.i]!;
    if (arg === "--") {
      cliRoots.push(...argv.slice(cursor.i + 1));
      break;
    }
    if (!arg.startsWith("-")) {
      cliRoots.push(arg);
      cursor.i += 1;
      continue;
    }

    const eq = arg.indexOf("=");
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);

    switch (flag) {
      case "--root":
        cliRoots.push(takeValue(flag, inline, argv, cursor));
        break;
      case "--read-only":
        readOnlyFlag = true;
        break;
      case "--auto-approve":
        autoApproveFlag = parseBoolean(flag, inline, true);
        break;
      case "--no-shell":
        allowShellFlag = false;
        break;
      case "--allow-shell":
        allowShellFlag = true;
        break;
      case "--no-network":
        allowNetworkFlag = false;
        break;
      case "--allow-network":
        allowNetworkFlag = true;
        break;
      case "--block-private-network":
        allowPrivateFlag = false;
        break;
      case "--allow-private-network":
        allowPrivateFlag = true;
        break;
      case "--no-login-shell-env":
        loginShellEnvFlag = false;
        break;
      case "--login-shell-env":
        loginShellEnvFlag = true;
        break;
      case "--shell-env-timeout":
        shellEnvTimeoutFlag = takeValue(flag, inline, argv, cursor);
        break;
      case "--shell":
        shellFlag = takeValue(flag, inline, argv, cursor);
        break;
      case "--python":
        pythonFlag = takeValue(flag, inline, argv, cursor);
        break;
      case "--timeout":
        timeoutFlag = takeValue(flag, inline, argv, cursor);
        break;
      case "--max-timeout":
        maxTimeoutFlag = takeValue(flag, inline, argv, cursor);
        break;
      case "--max-output":
        maxOutputFlag = takeValue(flag, inline, argv, cursor);
        break;
      case "--max-tasks":
        maxTasksFlag = takeValue(flag, inline, argv, cursor);
        break;
      case "--audit-log":
        auditFlag = takeValue(flag, inline, argv, cursor);
        break;
      case "--log-level":
        logLevelFlag = takeValue(flag, inline, argv, cursor);
        break;
      case "--log-json":
        logFormatFlag = "json";
        break;
      case "--disable":
        cliDisabled.push(...splitList(takeValue(flag, inline, argv, cursor), ","));
        break;
      case "--deny":
        cliDenyGlobs.push(takeValue(flag, inline, argv, cursor));
        break;
      case "--output-dir":
        outputDirFlag = takeValue(flag, inline, argv, cursor);
        break;
      default:
        throw new ConfigError(`Unknown option: ${flag}. Run with --help for usage.`);
    }
    cursor.i += 1;
  }

  const listSep = process.platform === "win32" ? ";" : ":";
  const explicitRoots = [
    ...splitList(env.LOCAL_CODE_MCP_ROOTS, listSep),
    ...splitList(env.LOCAL_CODE_MCP_ROOT, listSep),
    ...cliRoots,
  ];
  const roots = normalizeRoots(explicitRoots);
  // With an explicit root, relative paths resolve inside it; otherwise against the real user home.
  const baseDir = explicitRoots.length > 0 ? roots[0]! : realHomeDir();

  const readOnly = readOnlyFlag ?? parseBoolean("LOCAL_CODE_MCP_READ_ONLY", env.LOCAL_CODE_MCP_READ_ONLY, false);
  const autoApprove = autoApproveFlag ??
    parseBoolean("LOCAL_CODE_MCP_AUTO_APPROVE", env.LOCAL_CODE_MCP_AUTO_APPROVE, false);
  const allowShell = allowShellFlag ?? parseBoolean("LOCAL_CODE_MCP_ALLOW_SHELL", env.LOCAL_CODE_MCP_ALLOW_SHELL, true);
  const allowNetwork =
    allowNetworkFlag ?? parseBoolean("LOCAL_CODE_MCP_ALLOW_NETWORK", env.LOCAL_CODE_MCP_ALLOW_NETWORK, true);
  const allowPrivateNetwork =
    allowPrivateFlag ??
    parseBoolean("LOCAL_CODE_MCP_ALLOW_PRIVATE_NETWORK", env.LOCAL_CODE_MCP_ALLOW_PRIVATE_NETWORK, true);
  const loginShellEnv =
    loginShellEnvFlag ?? parseBoolean("LOCAL_CODE_MCP_LOGIN_SHELL_ENV", env.LOCAL_CODE_MCP_LOGIN_SHELL_ENV, true);
  const shellEnvTimeoutMs = parseInteger(
    "LOCAL_CODE_MCP_SHELL_ENV_TIMEOUT_MS",
    shellEnvTimeoutFlag ?? env.LOCAL_CODE_MCP_SHELL_ENV_TIMEOUT_MS,
    100,
    30_000,
    5000
  );

  const shell = shellFlag ?? env.LOCAL_CODE_MCP_SHELL ?? defaultShell();
  if (process.platform !== "win32" && !fs.existsSync(shell)) throw new ConfigError(`Shell does not exist: ${shell}`);

  const bashDefaultTimeoutMs = parseInteger(
    "LOCAL_CODE_MCP_TIMEOUT_MS",
    timeoutFlag ?? env.LOCAL_CODE_MCP_TIMEOUT_MS,
    100,
    3_600_000,
    DEFAULT_LIMITS.bashDefaultTimeoutMs
  );
  const bashMaxTimeoutMs = parseInteger(
    "LOCAL_CODE_MCP_MAX_TIMEOUT_MS",
    maxTimeoutFlag ?? env.LOCAL_CODE_MCP_MAX_TIMEOUT_MS,
    100,
    3_600_000,
    DEFAULT_LIMITS.bashMaxTimeoutMs
  );
  if (bashMaxTimeoutMs < bashDefaultTimeoutMs) {
    throw new ConfigError(`Maximum shell timeout (${bashMaxTimeoutMs}ms) must be >= default (${bashDefaultTimeoutMs}ms).`);
  }

  const maxOutputChars = parseInteger(
    "LOCAL_CODE_MCP_MAX_OUTPUT",
    maxOutputFlag ?? env.LOCAL_CODE_MCP_MAX_OUTPUT,
    1_000,
    2_000_000,
    DEFAULT_LIMITS.maxOutputChars
  );
  const maxTasks = parseInteger(
    "LOCAL_CODE_MCP_MAX_TASKS",
    maxTasksFlag ?? env.LOCAL_CODE_MCP_MAX_TASKS,
    1,
    64,
    DEFAULT_LIMITS.maxTasks
  );

  const disabled = new Set<ToolName>();
  for (const name of [...splitList(env.LOCAL_CODE_MCP_DISABLE_TOOLS, ","), ...cliDisabled]) {
    disabled.add(canonicalTool(name));
  }
  if (readOnly) for (const tool of MUTATING_TOOLS) disabled.add(tool);
  if (!allowShell) for (const tool of SHELL_TOOLS) disabled.add(tool);
  if (!allowNetwork) disabled.add("web_fetch");

  let lspServers: LspServer[] = [];
  if (!disabled.has("lsp")) {
    try {
      lspServers = parseLspServers(env.LOCAL_CODE_MCP_LSP_SERVERS);
    } catch (err) {
      throw new ConfigError(`Invalid LOCAL_CODE_MCP_LSP_SERVERS: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const denyGlobs = [...splitList(env.LOCAL_CODE_MCP_DENY_GLOBS, ","), ...cliDenyGlobs];

  const logLevel = (logLevelFlag ?? env.LOCAL_CODE_MCP_LOG_LEVEL ?? "info").toLowerCase();
  if (!isLogLevel(logLevel)) throw new ConfigError(`Invalid log level: "${logLevel}". Use debug, info, warn or error.`);
  const logFormat = (logFormatFlag ?? env.LOCAL_CODE_MCP_LOG_FORMAT ?? "text").toLowerCase();
  if (logFormat !== "text" && logFormat !== "json") throw new ConfigError(`Invalid log format: "${logFormat}".`);

  const outputDir = path.resolve(
    expandPathVariables(outputDirFlag ?? env.LOCAL_CODE_MCP_OUTPUT_DIR ?? defaultOutputDir())
  );
  if (fs.existsSync(outputDir) && !fs.statSync(outputDir).isDirectory()) {
    throw new ConfigError(`Output directory is not a directory: ${outputDir}`);
  }

  const auditRaw = auditFlag ?? env.LOCAL_CODE_MCP_AUDIT_LOG;
  const auditLogPath = auditRaw ? path.resolve(expandPathVariables(auditRaw)) : undefined;

  return {
    roots,
    baseDir,
    readOnly,
    autoApprove,
    allowShell,
    allowNetwork,
    allowPrivateNetwork,
    loginShellEnv,
    shellEnvTimeoutMs,
    shell,
    pythonPath: pythonFlag ?? env.LOCAL_CODE_MCP_PYTHON ?? "python3",
    bashDefaultTimeoutMs,
    bashMaxTimeoutMs,
    maxOutputChars,
    maxReadBytes: DEFAULT_LIMITS.maxReadBytes,
    maxImageBytes: DEFAULT_LIMITS.maxImageBytes,
    maxCommandOutputBytes: DEFAULT_LIMITS.maxCommandOutputBytes,
    maxTasks,
    disabledTools: disabled,
    lspServers,
    denyGlobs,
    outputDir,
    ...(auditLogPath ? { auditLogPath } : {}),
    logLevel,
    logFormat,
  };
}

export const HELP_TEXT = `\
${SERVER_NAME} ${VERSION}
De-sandboxed local coding MCP for Gemini App Task mode and other sandboxed agents.

Usage:
  ${SERVER_NAME} [roots...] [options]

Defaults (no configuration required):
  - Full filesystem access: allowed root is "/" unless a root is given.
  - Tool annotations describe each tool's effects.
  - Shell, Python and network access are enabled.

Options:
  --root <dir>                Restrict filesystem access to this root (repeatable).
  --read-only                 Disable write/edit and process execution tools, including lsp.
  --auto-approve              Use legacy permissive annotations in trusted clients.
  --no-shell                  Disable run_command, send_command_input, run_python and lsp.
  --no-network                Disable web_fetch.
  --block-private-network     Block web_fetch from localhost / private addresses.
  --no-login-shell-env        Do not resolve ~/.zshrc / ~/.bashrc exports at startup.
  --shell-env-timeout <ms>    Timeout for the login shell environment probe (default 5000).
  --shell <path>              Shell used by run_command (default: platform shell).
  --python <path>             Python interpreter used by run_python (default: python3).
  --timeout <ms>              Default shell and Python timeout (default ${DEFAULT_LIMITS.bashDefaultTimeoutMs}).
  --max-timeout <ms>          Hard command timeout ceiling (default ${DEFAULT_LIMITS.bashMaxTimeoutMs}).
  --max-output <chars>        Inline output budget before spilling to a log (default ${DEFAULT_LIMITS.maxOutputChars}).
  --max-tasks <n>             Maximum concurrent background commands (default ${DEFAULT_LIMITS.maxTasks}).
  --disable <tools>           Comma-separated tool names to hide.
  --deny <glob>               Optional path deny pattern (repeatable, off by default).
  --output-dir <dir>          Directory for spilled command output logs.
  --audit-log <file>          Append JSONL audit records to this file.
  --log-level <level>         debug | info | warn | error (default info).
  --log-json                  Emit structured JSON logs on stderr.
  -h, --help                  Show this help.
  -v, --version               Show the version.

Examples:
  ${SERVER_NAME}
  ${SERVER_NAME} --root ~/src/app
  ${SERVER_NAME} --root / --deny '**/.ssh/**' --audit-log /tmp/local-code-mcp.jsonl
`;
