import fs from "node:fs";
import path from "node:path";
import { getLoginShellEnv, realHomeDir } from "../utils/shell.js";
import { getAlternateScreenshotPath, suggestSimilarFile } from "../utils/file.js";
import { globToRegExp } from "../utils/glob.js";

export type PolicyErrorCode = "denied" | "not_found" | "outside_root" | "invalid";

export class PolicyError extends Error {
  constructor(
    message: string,
    readonly code: PolicyErrorCode
  ) {
    super(message);
    this.name = "PolicyError";
  }
}

export function isWithinPath(candidate: string, root: string): boolean {
  const normalizedRoot = root.endsWith(path.sep) && root !== path.sep ? root.slice(0, -1) : root;
  if (normalizedRoot === path.sep) return candidate.startsWith(path.sep);
  return candidate === normalizedRoot || candidate.startsWith(`${normalizedRoot}${path.sep}`);
}

function realpathOrNearest(absPath: string): string {
  if (fs.existsSync(absPath)) return fs.realpathSync(absPath);
  const missing: string[] = [];
  let cursor = absPath;
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    missing.unshift(path.basename(cursor));
    cursor = parent;
  }
  const base = fs.existsSync(cursor) ? fs.realpathSync(cursor) : cursor;
  return path.resolve(base, ...missing);
}

/**
 * Expand `~`, `$VAR` and `${VAR}` in a model-supplied path.
 * `$HOME` always means the real user home, even when a client sandbox has
 * overridden HOME for this process.
 */
export function expandPathVariables(input: string, env?: NodeJS.ProcessEnv): string {
  const home = realHomeDir();
  const loginEnv = env ? undefined : getLoginShellEnv();
  const lookup = (name: string): string | undefined => {
    if (env) return env[name];
    return loginEnv?.[name] ?? process.env[name];
  };
  let out = input.trim();
  if (out === "~") return home;
  if (out.startsWith("~/") || out.startsWith("~\\")) out = path.join(home, out.slice(2));

  out = out.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (match, braced, plain) => {
    const name = (braced ?? plain) as string;
    if (name === "HOME") return home;
    const value = lookup(name);
    return value !== undefined ? value : match;
  });

  if (process.platform === "win32") {
    out = out.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (match, name: string) => lookup(name) ?? match);
  }
  return out;
}

export interface ResolveOptions {
  mustExist?: boolean;
  forWrite?: boolean;
  tryMacScreenshot?: boolean;
  /** Override the base directory used for relative paths. */
  baseDir?: string;
}

export class PathPolicy {
  readonly roots: string[];
  readonly denyGlobs: string[];
  readonly baseDir: string;
  private readonly denyMatchers: RegExp[];

  constructor(roots: string[], options: { denyGlobs?: string[]; baseDir?: string } = {}) {
    if (roots.length === 0) throw new Error("PathPolicy requires at least one root.");
    this.roots = roots.map((root) => fs.realpathSync(root));
    this.baseDir = options.baseDir ?? process.cwd();
    this.denyGlobs = options.denyGlobs ?? [];
    const caseInsensitive = process.platform === "darwin" || process.platform === "win32";
    this.denyMatchers = this.denyGlobs.map((glob) => globToRegExp(glob, { caseInsensitive }));
  }

  get defaultRoot(): string {
    return this.roots[0]!;
  }

  isDeniedPath(targetPath: string): boolean {
    if (this.denyMatchers.length === 0) return false;
    const absolute = path.resolve(targetPath);
    const posixAbsolute = absolute.split(path.sep).join("/");
    const relatives = this.roots
      .map((root) => path.relative(root, absolute).split(path.sep).join("/"))
      .filter((rel) => rel && rel !== ".." && !rel.startsWith("../") && !path.isAbsolute(rel));

    for (const candidate of [posixAbsolute, ...relatives]) {
      let current = candidate;
      do {
        if (this.denyMatchers.some((matcher) => matcher.test(current))) return true;
        const slash = current.lastIndexOf("/");
        current = slash === 0 && current.length > 1 ? "/" : current.slice(0, Math.max(0, slash));
      } while (current);
    }
    return false;
  }

  /** Enforce policy for paths enumerated by a search engine, without following symlink entries. */
  isSearchPathAllowed(file: string): boolean {
    if (this.isDeniedPath(file)) return false;
    try {
      return !fs.lstatSync(file).isSymbolicLink() && this.isAllowedPath(fs.realpathSync(file));
    } catch {
      return false;
    }
  }

  isAllowedPath(realPath: string): boolean {
    if (this.isDeniedPath(realPath)) return false;
    return this.roots.some((root) => isWithinPath(realPath, root));
  }

  resolve(inputPath: string | undefined, options: ResolveOptions = {}): string {
    const raw = inputPath === undefined ? "" : expandPathVariables(inputPath);
    if (raw.includes("\0")) throw new PolicyError("Path contains a NUL byte.", "invalid");
    const base = options.baseDir ?? this.baseDir;
    const candidate = raw ? (path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(base, raw)) : base;

    if (this.isDeniedPath(candidate)) {
      throw new PolicyError(`Access denied: "${inputPath ?? candidate}" targets a denied location.`, "denied");
    }

    if (options.mustExist && !fs.existsSync(candidate)) {
      if (options.tryMacScreenshot) {
        const alt = getAlternateScreenshotPath(candidate);
        if (alt && fs.existsSync(alt)) {
          return this.resolve(alt, { ...options, tryMacScreenshot: false });
        }
      }
      const suggestion = suggestSimilarFile(candidate);
      const hint = suggestion && this.isAllowedPath(suggestion) ? ` Did you mean "${suggestion}"?` : "";
      throw new PolicyError(`Path does not exist: ${candidate}.${hint}`, "not_found");
    }

    const realTarget = realpathOrNearest(candidate);
    if (this.isDeniedPath(realTarget)) {
      throw new PolicyError(`Access denied: "${inputPath ?? candidate}" resolves to a denied location.`, "denied");
    }
    if (!this.isAllowedPath(realTarget)) {
      throw new PolicyError(
        `Access denied: "${inputPath ?? candidate}" (${realTarget}) is outside allowed roots: ${this.roots.join(", ")}`,
        "outside_root"
      );
    }

    if (options.forWrite) {
      if (fs.existsSync(realTarget)) {
        if (fs.statSync(realTarget).isDirectory()) {
          throw new PolicyError(`Cannot write to a directory: ${realTarget}`, "invalid");
        }
      } else {
        const parent = path.dirname(realTarget);
        if (!fs.existsSync(parent)) {
          const ancestor = realpathOrNearest(parent);
          if (!this.isAllowedPath(ancestor)) {
            throw new PolicyError(`Access denied: parent of "${realTarget}" is outside allowed roots.`, "outside_root");
          }
        }
      }
    }
    return realTarget;
  }
}
