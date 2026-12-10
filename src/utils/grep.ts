import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { augmentPath, buildChildEnv, getLoginShellEnv } from "./shell.js";
import { decodeText, looksBinary } from "./file.js";
import { matchGlob } from "./glob.js";
import { walkDirectory } from "./walk.js";
import { VCS_SKIP_DIRS } from "../constants/version.js";

export interface GrepOptions {
  root: string;
  query: string;
  isRegex: boolean;
  caseInsensitive: boolean;
  include?: string;
  exclude?: string;
  denyGlobs?: string[];
  isDeniedPath?: (targetPath: string) => boolean;
  maxResults: number;
  contextLines: number;
}

export interface GrepResult {
  output: string;
  engine: "rg" | "js";
  truncated: boolean;
  note?: string;
}

let rgPathCache: string | null | undefined;

export function findRipgrep(): string | null {
  if (rgPathCache !== undefined) return rgPathCache;
  const pathValue = augmentPath(getLoginShellEnv()?.PATH ?? process.env.PATH ?? "");
  for (const dir of pathValue.split(":")) {
    if (!dir) continue;
    const candidate = path.join(dir, "rg");
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        rgPathCache = candidate;
        return candidate;
      }
    } catch {
      // Ignore.
    }
  }
  const probe = spawnSync("rg", ["--version"], { encoding: "utf8", env: { ...process.env, PATH: pathValue } });
  rgPathCache = probe.status === 0 ? "rg" : null;
  return rgPathCache;
}

async function runRipgrep(binary: string, options: GrepOptions): Promise<GrepResult> {
  const args = [
    "--line-number",
    "--no-heading",
    "--color",
    "never",
    "--with-filename",
    "--max-columns",
    "500",
    "--max-columns-preview",
    "--no-messages",
  ];
  if (!options.isRegex) args.push("--fixed-strings");
  if (options.caseInsensitive) args.push("--ignore-case");
  if (options.contextLines > 0) args.push("-C", String(options.contextLines));
  if (options.include) args.push("--glob", options.include);
  if (options.exclude) args.push("--glob", `!${options.exclude}`);
  if (options.denyGlobs) {
    for (const glob of options.denyGlobs) args.push("--glob", `!${glob}`);
  }
  args.push("-e", options.query, "--", options.root);

  const lineCap =
    options.contextLines > 0
      ? options.maxResults * (2 + options.contextLines * 2)
      : options.maxResults;

  return await new Promise<GrepResult>((resolve, reject) => {
    const child = spawn(binary, args, { env: buildChildEnv() });
    const decoder = new StringDecoder("utf8");
    let out = "";
    let err = "";
    let newlineCount = 0;
    let truncated = false;
    const cap = 8 * 1024 * 1024;
    child.stdout.on("data", (chunk: Buffer) => {
      if (truncated) return;
      const text = decoder.write(chunk);
      out += text;
      for (let i = 0; i < text.length; i++) {
        if (text.charCodeAt(i) === 10) newlineCount += 1;
      }
      if (out.length > cap || newlineCount > lineCap) {
        truncated = true;
        if (out.length > cap) out = out.slice(0, cap);
        child.kill("SIGTERM");
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (err.length < 64 * 1024) err += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      out += decoder.end();
      if (code === 2 && !truncated) {
        resolve({ output: err.trim() || "ripgrep failed.", engine: "rg", truncated: false, note: "rg-error" });
        return;
      }
      const lines = out.split(/\r?\n/).filter(Boolean);
      const kept = lines.slice(0, lineCap);
      resolve({
        output: kept.join("\n"),
        engine: "rg",
        truncated: truncated || lines.length > kept.length,
      });
    });
  });
}

export function runJsFallback(options: GrepOptions): GrepResult {
  let regex: RegExp | undefined;
  if (options.isRegex) {
    try {
      regex = new RegExp(options.query, options.caseInsensitive ? "i" : "");
    } catch (err) {
      return {
        output: err instanceof Error ? err.message : String(err),
        engine: "js",
        truncated: false,
        note: "regex-error",
      };
    }
  }
  const needle = options.caseInsensitive ? options.query.toLowerCase() : options.query;
  const outputLines: string[] = [];
  let matchCount = 0;
  let truncated = false;

  const scanFile = (filePath: string, displayPath: string): boolean => {
    if (options.isDeniedPath?.(filePath)) return true;
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile() || stat.size > 5 * 1024 * 1024) return true;
      const buffer = fs.readFileSync(filePath);
      if (looksBinary(buffer)) return true;
      const lines = decodeText(buffer).split(/\r?\n/);
      let lastPrintedLine = -1;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        const haystack = options.caseInsensitive && !regex ? line.toLowerCase() : line;
        const hit = regex ? regex.test(line) : haystack.includes(needle);
        if (hit) {
          if (options.contextLines > 0) {
            const from = Math.max(0, i - options.contextLines);
            const to = Math.min(lines.length - 1, i + options.contextLines);
            if (lastPrintedLine !== -1 && from > lastPrintedLine + 1) outputLines.push("--");
            for (let j = Math.max(from, lastPrintedLine + 1); j <= to; j++) {
              const sep = j === i ? ":" : "-";
              outputLines.push(`${displayPath}${sep}${j + 1}${sep}${lines[j]!.slice(0, 500)}`);
            }
            lastPrintedLine = Math.max(lastPrintedLine, to);
          } else {
            outputLines.push(`${displayPath}:${i + 1}:${line.slice(0, 500)}`);
          }
          matchCount += 1;
          if (matchCount >= options.maxResults) {
            truncated = true;
            return false;
          }
        }
      }
    } catch {
      // Skip unreadable file.
    }
    return true;
  };

  const rootStat = fs.statSync(options.root);
  if (rootStat.isFile()) {
    scanFile(options.root, options.root);
  } else {
    walkDirectory(options.root, {
      maxDepth: 30,
      maxEntries: 100_000,
      skipDirNames: VCS_SKIP_DIRS,
      deadline: Date.now() + 20_000,
      shouldEnterDirectory(entry) {
        return !options.isDeniedPath?.(entry.path);
      },
      onEntry(entry) {
        if (entry.isDirectory) return;
        if (options.isDeniedPath?.(entry.path)) return;
        const rel = entry.relative.split(path.sep).join("/");
        const matchPattern = (pattern: string): boolean =>
          matchGlob(pattern.includes("/") ? rel : entry.name, pattern);
        if (options.include && !matchPattern(options.include)) return;
        if (options.exclude && matchPattern(options.exclude)) return;
        return scanFile(entry.path, entry.relative);
      },
    });
  }

  return {
    output: outputLines.join("\n"),
    engine: "js",
    truncated,
    note: "ripgrep not found; used the built-in scanner (regular files only, .gitignore not honored)",
  };
}

export async function grepSearch(options: GrepOptions): Promise<GrepResult> {
  const rg = findRipgrep();
  if (rg) return await runRipgrep(rg, options);
  return runJsFallback(options);
}
