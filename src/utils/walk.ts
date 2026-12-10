import fs from "node:fs";
import path from "node:path";

export interface WalkEntry {
  path: string;
  relative: string;
  name: string;
  depth: number;
  isDirectory: boolean;
  isSymbolicLink: boolean;
}

export interface WalkOptions {
  maxDepth?: number;
  maxEntries?: number;
  /** Directory basenames to skip anywhere in the tree. */
  skipDirNames?: Set<string>;
  /** Called for every entry; return false to stop the walk. */
  onEntry?: (entry: WalkEntry) => boolean | void;
  /** Called before descending into a directory; return false to skip that subtree. */
  shouldEnterDirectory?: (entry: WalkEntry) => boolean;
  /** Optional deadline in epoch ms. */
  deadline?: number;
}

export interface WalkResult {
  visited: number;
  stopped: boolean;
}

/** Iterative, symlink-safe directory walk (never follows symlinked directories). */
export function walkDirectory(root: string, options: WalkOptions = {}): WalkResult {
  const maxDepth = options.maxDepth ?? 10;
  const maxEntries = options.maxEntries ?? 200_000;
  const stack: Array<{ dir: string; relative: string; depth: number }> = [{ dir: root, relative: "", depth: 0 }];
  let visited = 0;
  let stopped = false;

  while (stack.length > 0) {
    const current = stack.pop()!;
    if (options.deadline !== undefined && Date.now() > options.deadline) {
      stopped = true;
      break;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      visited += 1;
      if (visited > maxEntries) {
        stopped = true;
        break;
      }
      const full = path.join(current.dir, entry.name);
      const relative = current.relative ? path.join(current.relative, entry.name) : entry.name;
      const isDirectory = entry.isDirectory();
      const isSymbolicLink = entry.isSymbolicLink();
      const walkEntry: WalkEntry = {
        path: full,
        relative,
        name: entry.name,
        depth: current.depth + 1,
        isDirectory,
        isSymbolicLink,
      };
      if (options.onEntry) {
        const keepGoing = options.onEntry(walkEntry);
        if (keepGoing === false) {
          stopped = true;
          break;
        }
      }
      if (
        isDirectory &&
        !isSymbolicLink &&
        current.depth + 1 < maxDepth &&
        !options.skipDirNames?.has(entry.name) &&
        options.shouldEnterDirectory?.(walkEntry) !== false
      ) {
        stack.push({ dir: full, relative, depth: current.depth + 1 });
      }
    }
    if (stopped) break;
  }
  return { visited, stopped };
}
