import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const pkg = require("../../package.json") as { version?: string };

export const SERVER_NAME = "local-code-mcp";
export const VERSION = pkg.version ?? "0.0.0";

/** Version-control metadata directories excluded from recursive listings and searches. */
export const VCS_SKIP_DIRS = new Set([".git", ".svn", ".hg", ".bzr", ".jj", ".sl"]);

export const DEFAULT_LIMITS = {
  readLines: 2000,
  maxLineChars: 2000,
  maxReadBytes: 16 * 1024 * 1024,
  maxImageBytes: 20 * 1024 * 1024,
  maxOutputChars: 40_000,
  maxCommandOutputBytes: 16 * 1024 * 1024,
  bashDefaultTimeoutMs: 120_000,
  bashMaxTimeoutMs: 600_000,
  maxTasks: 16,
  grepLimit: 50,
  grepMaxLimit: 5000,
  globLimit: 50,
  globMaxLimit: 2000,
  findFoldersLimit: 50,
  maxTodos: 200,
} as const;

/** Directory names that are skipped when searching the whole home directory. */
export const HOME_SEARCH_SKIP_DIRS = new Set([
  "Library",
  ".Trash",
  "node_modules",
  ".git",
  ".cache",
  "Applications",
  ".npm",
  ".bun",
  ".cargo",
  ".rustup",
  ".pyenv",
  ".nvm",
  ".volta",
  ".local",
]);

export const INSTRUCTION_FILE_NAMES = ["GEMINI.md", "AGENTS.md"] as const;
