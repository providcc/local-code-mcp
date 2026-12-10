import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { INSTRUCTION_FILE_NAMES } from "../constants/version.js";

const MANIFEST_NAMES = [
  "package.json",
  "tsconfig.json",
  "pyproject.toml",
  "requirements.txt",
  "Cargo.toml",
  "go.mod",
  "Gemfile",
  "pom.xml",
  "build.gradle",
  "Makefile",
  "Taskfile.yml",
  "Dockerfile",
  "compose.yaml",
  "docker-compose.yml",
];

export interface ProjectInstructions {
  filename: string;
  content: string;
  truncated: boolean;
}

export interface ProjectInfo {
  baseDir: string;
  instructionFiles: string[];
  manifests: string[];
  gitHead?: string;
  gitBranch?: string;
}

function capText(text: string, maxChars: number): { content: string; truncated: boolean } {
  if (text.length <= maxChars) return { content: text, truncated: false };
  return { content: `${text.slice(0, maxChars)}\n... [truncated]`, truncated: true };
}

/** Load GEMINI.md / AGENTS.md from the server working directory. */
export function loadProjectInstructions(baseDir: string, maxChars = 8000): ProjectInstructions | undefined {
  const parts: string[] = [];
  const names: string[] = [];
  let truncated = false;
  for (const name of INSTRUCTION_FILE_NAMES) {
    const filePath = path.join(baseDir, name);
    try {
      if (!fs.statSync(filePath).isFile()) continue;
      const capped = capText(fs.readFileSync(filePath, "utf8"), maxChars);
      truncated ||= capped.truncated;
      names.push(name);
      parts.push(`--- ${name} ---\n${capped.content}`);
    } catch {
      // Missing or unreadable instruction file.
    }
  }
  if (parts.length === 0) return undefined;
  return { filename: names.join(", "), content: parts.join("\n\n"), truncated };
}

function resolveGitDir(baseDir: string): string | undefined {
  const gitPath = path.join(baseDir, ".git");
  try {
    const stat = fs.statSync(gitPath);
    if (stat.isDirectory()) return gitPath;
    if (stat.isFile()) {
      const firstLine = fs.readFileSync(gitPath, "utf8").split(/\r?\n/, 1)[0]?.trim() ?? "";
      if (firstLine.startsWith("gitdir:")) {
        return path.resolve(baseDir, firstLine.slice("gitdir:".length).trim());
      }
    }
  } catch {
    // Not a git repository.
  }
  return undefined;
}

function readGitHead(baseDir: string): { head?: string; branch?: string } {
  const gitDir = resolveGitDir(baseDir);
  if (!gitDir) return {};
  try {
    const head = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
    if (head.startsWith("ref: ")) {
      const ref = head.slice(5);
      const branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
      try {
        const sha = fs.readFileSync(path.join(gitDir, ref), "utf8").trim();
        return { head: sha, branch };
      } catch {
        return { branch };
      }
    }
    return { head };
  } catch {
    return {};
  }
}

export function inspectProject(baseDir: string): ProjectInfo {
  const instructionFiles: string[] = [];
  for (const name of INSTRUCTION_FILE_NAMES) {
    try {
      if (fs.statSync(path.join(baseDir, name)).isFile()) instructionFiles.push(name);
    } catch {
      // Ignore.
    }
  }
  const manifests = MANIFEST_NAMES.filter((name) => {
    try {
      return fs.statSync(path.join(baseDir, name)).isFile();
    } catch {
      return false;
    }
  });
  const git = readGitHead(baseDir);
  return {
    baseDir,
    instructionFiles,
    manifests,
    ...(git.head ? { gitHead: git.head } : {}),
    ...(git.branch ? { gitBranch: git.branch } : {}),
  };
}

/** Best-effort current git branch for status displays. */
export function currentGitBranch(baseDir: string): string | undefined {
  try {
    const out = execFileSync("git", ["-C", baseDir, "rev-parse", "--abbrev-ref", "HEAD"], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}
