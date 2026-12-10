import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  augmentPath,
  buildChildEnv,
  getLoginShellEnv,
  killProcessGroup,
  registerChildGroup,
  unregisterChildGroup,
} from "./shell.js";
import { decodeText, looksBinary } from "./file.js";
import { matchGlob } from "./glob.js";
import { walkDirectory } from "./walk.js";
import { VCS_SKIP_DIRS } from "../constants/version.js";

const RG_TIMEOUT_MS = 30_000;

export interface GrepOptions {
  root: string;
  query: string;
  isRegex: boolean;
  caseInsensitive: boolean;
  include?: string;
  exclude?: string;
  isPathAllowed?: (targetPath: string) => boolean;
  maxResults: number;
  contextLines: number;
  /** Search dotfiles and dot-directories (default false, matching ripgrep). */
  includeHidden?: boolean;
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

function selectionArgs(options: GrepOptions): string[] {
  const args = ["--no-config", "--no-follow"];
  if (options.includeHidden) {
    args.push("--hidden");
    for (const dir of VCS_SKIP_DIRS) args.push("--glob", `!**/${dir}/**`);
  }
  if (options.include) args.push("--glob", options.include);
  if (options.exclude) args.push("--glob", `!${options.exclude}`);
  return args;
}

function outputLineCap(options: GrepOptions): number {
  return options.contextLines > 0
    ? options.maxResults * (2 + options.contextLines * 2)
    : options.maxResults;
}

async function runRipgrep(
  binary: string,
  options: GrepOptions,
  paths = [options.root],
  lineCap = outputLineCap(options),
  deadline = Date.now() + RG_TIMEOUT_MS
): Promise<GrepResult> {
  const args = [
    ...selectionArgs(options),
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
  args.push("-e", options.query, "--", ...paths);

  return await new Promise<GrepResult>((resolve, reject) => {
    const child = spawn(binary, args, {
      env: buildChildEnv(),
      detached: process.platform !== "win32",
    });
    registerChildGroup(child.pid);
    const decoder = new StringDecoder("utf8");
    let out = "";
    let err = "";
    let newlineCount = 0;
    let truncated = false;
    let timedOut = false;
    const cap = 8 * 1024 * 1024;
    const remainingMs = Math.max(1, deadline - Date.now());
    const timer = setTimeout(() => {
      timedOut = true;
      truncated = true;
      if (child.pid) void killProcessGroup(child.pid, 500);
      else child.kill("SIGTERM");
    }, remainingMs);
    timer.unref?.();

    const cleanup = (): void => {
      clearTimeout(timer);
      unregisterChildGroup(child.pid);
    };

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
        if (child.pid) void killProcessGroup(child.pid, 500);
        else child.kill("SIGTERM");
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (err.length < 64 * 1024) err += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      cleanup();
      reject(error);
    });
    child.on("close", (code) => {
      cleanup();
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
        ...(timedOut ? { note: "search timed out; partial results shown" } : {}),
      });
    });
  });
}

/** Enumerate with ripgrep's ignore rules, then search only files allowed by the path policy. */
async function searchAllowedFiles(binary: string, options: GrepOptions): Promise<GrepResult> {
  const deadline = Date.now() + RG_TIMEOUT_MS;
  const listing = spawn(binary, [...selectionArgs(options), "--files", "--null", "--", options.root], {
    env: buildChildEnv(),
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "ignore"],
  });
  registerChildGroup(listing.pid);
  let startupError: Error | undefined;
  let timedOut = false;
  listing.on("error", (err) => { startupError = err; });
  const closed = new Promise<number | null>((resolve) => listing.once("close", resolve));
  const timer = setTimeout(() => {
    timedOut = true;
    if (listing.pid) void killProcessGroup(listing.pid, 500);
    else listing.kill("SIGTERM");
  }, RG_TIMEOUT_MS);
  timer.unref?.();

  const outputs: string[] = [];
  let lineBudget = outputLineCap(options);
  let charBudget = 8 * 1024 * 1024;
  let truncated = false;
  let batch: string[] = [];
  let batchSize = 0;
  const flush = async (): Promise<GrepResult | undefined> => {
    if (batch.length === 0) return;
    if (Date.now() >= deadline) {
      timedOut = true;
      truncated = true;
      batch = [];
      batchSize = 0;
      return;
    }
    const result = await runRipgrep(binary, options, batch, lineBudget, deadline);
    batch = [];
    batchSize = 0;
    if (result.note === "rg-error" || result.note === "regex-error") return result;
    if (result.note) timedOut = true;
    if (result.output) {
      outputs.push(result.output.slice(0, charBudget));
      lineBudget -= result.output.split("\n").length;
      charBudget -= result.output.length;
    }
    truncated ||= result.truncated || lineBudget <= 0 || charBudget <= 0;
  };

  try {
    let pending = "";
    for await (const chunk of listing.stdout.setEncoding("utf8")) {
      const names = (pending + chunk).split("\0");
      pending = names.pop()!;
      for (const file of names) {
        if (!options.isPathAllowed?.(file)) continue;
        const cost = Math.max(Buffer.byteLength(file), file.length * 2) + 8;
        if (batch.length > 0 && batchSize + cost > 12_000) {
          const error = await flush();
          if (error) return error;
          if (truncated || timedOut) break;
        }
        batch.push(file);
        batchSize += cost;
      }
      if (truncated || timedOut) break;
    }
    if (!truncated && !timedOut) {
      const status = await closed;
      if (startupError) throw startupError;
      if (status !== 0 && status !== 1) {
        return { output: "Could not enumerate files for restricted search.", engine: "rg", truncated: false, note: "rg-error" };
      }
      const error = await flush();
      if (error) return error;
    }
    return {
      output: outputs.join("\n"),
      engine: "rg",
      truncated: truncated || timedOut,
      ...(timedOut ? { note: "search timed out; partial results shown" } : {}),
    };
  } finally {
    clearTimeout(timer);
    if (listing.exitCode === null && listing.signalCode === null) {
      if (listing.pid) await killProcessGroup(listing.pid, 500);
      else listing.kill("SIGTERM");
    }
    await closed;
    unregisterChildGroup(listing.pid);
  }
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
    if (options.isPathAllowed && !options.isPathAllowed(filePath)) return true;
    try {
      const stat = fs.lstatSync(filePath);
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
    const walk = walkDirectory(options.root, {
      maxDepth: 30,
      maxEntries: 100_000,
      skipDirNames: VCS_SKIP_DIRS,
      deadline: Date.now() + 20_000,
      shouldEnterDirectory(entry) {
        if (!options.includeHidden && entry.name.startsWith(".")) return false;
        return options.isPathAllowed?.(entry.path) ?? true;
      },
      onEntry(entry) {
        if (entry.isDirectory || entry.isSymbolicLink) return;
        if (!options.includeHidden && entry.name.startsWith(".")) return;
        const rel = entry.relative.split(path.sep).join("/");
        const matchPattern = (pattern: string): boolean =>
          matchGlob(pattern.includes("/") ? rel : entry.name, pattern);
        if (options.include && !matchPattern(options.include)) return;
        if (options.exclude && matchPattern(options.exclude)) return;
        return scanFile(entry.path, entry.relative);
      },
    });
    truncated ||= walk.stopped;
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
  if (rg) {
    if (options.isPathAllowed && fs.statSync(options.root).isDirectory()) {
      return await searchAllowedFiles(rg, options);
    }
    return await runRipgrep(rg, options);
  }
  return runJsFallback(options);
}
