import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const pkg = require("../../package.json") as {
  version?: string;
  description?: string;
  homepage?: string;
};

export const SERVER_NAME = "local-code-mcp";
export const SERVER_TITLE = "Local Code MCP";
export const SERVER_DESCRIPTION =
  pkg.description ??
  "De-sandboxed local coding MCP server: full file access, shell, background tasks, Python and web fetch.";
export const SERVER_WEBSITE_URL = pkg.homepage ?? "https://github.com/providcc/local-code-mcp";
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
} as const;
