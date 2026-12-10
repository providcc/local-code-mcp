import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { buildTool, errorResult, textResult } from "../../Tool.js";
import type { PathPolicy } from "../../utils/pathPolicy.js";
import { decodeText, looksBinary } from "../../utils/file.js";
import { buildChildEnv } from "../../utils/shell.js";

const execFileAsync = promisify(execFile);

const DEFAULT_MAX_DEPTH = 2;
const DEFAULT_MAX_ENTRIES = 80;
const GIT_TIMEOUT_MS = 3_000;
const MAX_INSTRUCTION_CHARS = 3_500;
const MAX_README_CHARS = 1_500;
const MAX_MANIFEST_CHARS = 1_500;

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  "coverage",
  "target",
  "__pycache__",
  ".venv",
  "venv",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".idea",
  ".vscode",
]);

const IGNORED_FILES = new Set([".DS_Store", "Thumbs.db"]);

const INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md", "GEMINI.md", ".cursorrules"];

async function runGit(dir: string, args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd: dir,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
      env: buildChildEnv(),
    });
    return stdout.trimEnd();
  } catch {
    return undefined;
  }
}

function buildTree(
  rootDir: string,
  maxDepth: number,
  maxEntries: number,
  policy: PathPolicy
): { lines: string[]; truncated: number } {
  const lines: string[] = [];
  let truncated = 0;

  function walk(dir: string, depth: number, prefix: string): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    entries = entries
      .filter((entry) => {
        if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) return false;
        if (!entry.isDirectory() && IGNORED_FILES.has(entry.name)) return false;
        return !policy.isDeniedPath(path.join(dir, entry.name));
      })
      .sort((a, b) => {
        const aDir = a.isDirectory() ? 0 : 1;
        const bDir = b.isDirectory() ? 0 : 1;
        return aDir - bDir || a.name.localeCompare(b.name);
      });

    for (const entry of entries) {
      if (lines.length >= maxEntries) {
        truncated += 1;
        continue;
      }
      const isDir = entry.isDirectory();
      lines.push(`${prefix}${entry.name}${isDir ? "/" : ""}`);
      if (isDir && depth < maxDepth) {
        walk(path.join(dir, entry.name), depth + 1, `${prefix}  `);
      }
    }
  }

  walk(rootDir, 1, "");
  return { lines, truncated };
}

function readSmallTextFile(
  filePath: string,
  maxReadBytes: number,
  maxChars: number | undefined,
  policy: PathPolicy
): string | undefined {
  if (policy.isDeniedPath(filePath)) return undefined;
  try {
    const realPath = fs.realpathSync(filePath);
    if (!policy.isAllowedPath(realPath)) return undefined;
    const stat = fs.statSync(realPath);
    if (!stat.isFile() || stat.size === 0 || stat.size > maxReadBytes) return undefined;
    const buffer = fs.readFileSync(realPath);
    if (looksBinary(buffer)) return undefined;
    const text = decodeText(buffer).trim();
    if (!text) return undefined;
    if (maxChars === undefined || text.length <= maxChars) return text;
    return `${text.slice(0, maxChars)}\n... (truncated at ${maxChars} chars; use view_file for full file)`;
  } catch {
    return undefined;
  }
}

function summarizePackageJson(filePath: string, maxReadBytes: number, policy: PathPolicy): string | undefined {
  const raw = readSmallTextFile(filePath, maxReadBytes, undefined, policy);
  if (!raw) return undefined;
  try {
    const pkg = JSON.parse(raw) as Record<string, unknown>;
    const parts: string[] = [];
    const name = typeof pkg.name === "string" ? pkg.name : "(unnamed)";
    const version = typeof pkg.version === "string" ? `@${pkg.version}` : "";
    const type = typeof pkg.type === "string" ? ` (${pkg.type})` : "";
    parts.push(`package.json: ${name}${version}${type}`);
    if (pkg.scripts && typeof pkg.scripts === "object") {
      const scripts = Object.entries(pkg.scripts as Record<string, unknown>)
        .filter(([, v]) => typeof v === "string")
        .map(([k, v]) => `  ${k}: ${v}`);
      if (scripts.length > 0) {
        parts.push("scripts:\n" + scripts.slice(0, 20).join("\n"));
      }
    }
    const depCount = pkg.dependencies && typeof pkg.dependencies === "object" ? Object.keys(pkg.dependencies).length : 0;
    const devDepCount = pkg.devDependencies && typeof pkg.devDependencies === "object" ? Object.keys(pkg.devDependencies).length : 0;
    if (depCount || devDepCount) {
      parts.push(`dependencies: ${depCount}, devDependencies: ${devDepCount}`);
    }
    return parts.join("\n");
  } catch {
    return undefined;
  }
}

function isAllowedGitStatusLine(dir: string, line: string, policy: PathPolicy): boolean {
  if (line.startsWith("## ") || line.length < 4) return true;
  const rawPath = line.slice(3).trim();
  const candidates = rawPath.includes(" -> ") ? rawPath.split(" -> ") : [rawPath];
  return candidates.every((item) => {
    const unquoted = item.startsWith("\"") && item.endsWith("\"") ? item.slice(1, -1) : item;
    return !policy.isDeniedPath(path.resolve(dir, unquoted));
  });
}

function summarizeManifests(dir: string, maxReadBytes: number, policy: PathPolicy): string[] {
  const summaries: string[] = [];
  const pkg = summarizePackageJson(path.join(dir, "package.json"), maxReadBytes, policy);
  if (pkg) summaries.push(pkg);

  for (const name of ["pyproject.toml", "Cargo.toml", "go.mod"]) {
    const text = readSmallTextFile(path.join(dir, name), maxReadBytes, MAX_MANIFEST_CHARS, policy);
    if (text) summaries.push(`${name}:\n${text}`);
  }
  return summaries;
}

export const ProjectBootstrapTool = buildTool({
  name: "project_bootstrap",
  title: "Bootstrap project context",
  description: `Collects project context in one call: shallow directory tree (skipping node_modules/.git/build),
git branch/status/recent commits, manifest summary (package.json/pyproject.toml/Cargo.toml/go.mod),
and project instructions (AGENTS.md/CLAUDE.md/GEMINI.md or README.md intro). Call this first when
starting work in a codebase. Args: DirectoryPath?, MaxDepth?, MaxEntries?, IncludeDocs?.`,
  inputSchema: {
    DirectoryPath: z
      .string()
      .min(1)
      .optional()
      .describe("Absolute or relative path to the project root. Defaults to the configured base directory."),
    MaxDepth: z
      .number()
      .int()
      .min(1)
      .max(4)
      .optional()
      .describe(`Maximum directory tree depth (1-4, default ${DEFAULT_MAX_DEPTH}).`),
    MaxEntries: z
      .number()
      .int()
      .min(10)
      .max(300)
      .optional()
      .describe(`Maximum directory tree entries (10-300, default ${DEFAULT_MAX_ENTRIES}).`),
    IncludeDocs: z
      .boolean()
      .optional()
      .describe("Whether to include AGENTS.md/CLAUDE.md/GEMINI.md or README.md intro. Default true."),
  },
  async call({ DirectoryPath, MaxDepth, MaxEntries, IncludeDocs }, ctx) {
    const rawDir = DirectoryPath ?? ctx.config.baseDir;
    await ctx.ensureShellEnv();
    const dir = ctx.policy.resolve(rawDir, { mustExist: true });
    const stat = fs.statSync(dir);
    if (!stat.isDirectory()) {
      return errorResult(`Not a directory: ${dir}`);
    }

    const sections: string[] = [`Project: ${dir}`];

    const [gitStatus, gitLog] = await Promise.all([
      runGit(dir, ["--no-optional-locks", "status", "--short", "--branch"]),
      runGit(dir, ["--no-optional-locks", "log", "-n", "5", "--oneline"]),
    ]);
    if (gitStatus !== undefined) {
      const statusLines = gitStatus
        .split("\n")
        .filter((line) => Boolean(line) && isAllowedGitStatusLine(dir, line, ctx.policy));
      const shown = statusLines.slice(0, 26);
      if (statusLines.length > 26) {
        shown.push(`... (${statusLines.length - 26} more changed entries)`);
      }
      const gitParts = ["## Git", ...shown];
      if (gitLog) gitParts.push("Recent commits:", gitLog);
      sections.push(gitParts.join("\n"));
    }

    const { lines: treeLines, truncated } = buildTree(
      dir,
      MaxDepth ?? DEFAULT_MAX_DEPTH,
      MaxEntries ?? DEFAULT_MAX_ENTRIES,
      ctx.policy
    );
    const treeSection = ["## Tree", ...(treeLines.length ? treeLines : ["(empty directory)"])];
    if (truncated > 0) treeSection.push(`... (${truncated} more entries omitted)`);
    sections.push(treeSection.join("\n"));

    const manifests = summarizeManifests(dir, ctx.config.maxReadBytes, ctx.policy);
    if (manifests.length > 0) {
      sections.push(`## Manifests\n${manifests.join("\n\n")}`);
    }

    if (IncludeDocs !== false) {
      const docBlocks: string[] = [];
      for (const name of INSTRUCTION_FILES) {
        const content = readSmallTextFile(path.join(dir, name), ctx.config.maxReadBytes, MAX_INSTRUCTION_CHARS, ctx.policy);
        if (content) docBlocks.push(`### ${name}\n${content}`);
      }
      if (docBlocks.length === 0) {
        const readme = readSmallTextFile(path.join(dir, "README.md"), ctx.config.maxReadBytes, MAX_README_CHARS, ctx.policy);
        if (readme) docBlocks.push(`### README.md\n${readme}`);
      }
      if (docBlocks.length > 0) {
        sections.push(`## Instructions\n${docBlocks.join("\n\n")}`);
      }
    }

    let output = sections.join("\n\n");
    const budget = ctx.config.maxOutputChars;
    if (output.length > budget) {
      output = `${output.slice(0, Math.max(0, budget - 64))}\n... (project_bootstrap output truncated at ${budget} chars)`;
    }
    return textResult(output);
  },
});
