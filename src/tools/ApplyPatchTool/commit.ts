import fs from "node:fs";
import path from "node:path";

export interface FileChange {
  path: string;
  before?: fs.Stats;
  after?: Buffer;
  mode?: number;
}

function lstatIfPresent(file: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

function sameFile(a: fs.Stats, b: fs.Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode &&
    a.size === b.size && a.mtimeMs === b.mtimeMs;
}

function assertUnchanged(file: string, before?: fs.Stats): void {
  const current = lstatIfPresent(file);
  if (!before ? current !== undefined :
    !current || !sameFile(current, before) || current.ctimeMs !== before.ctimeMs) {
    throw new Error(`Path changed since patch validation: ${file}`);
  }
}

/** Check every destination and return directories to create, parents first. */
export function planDirectories(changes: FileChange[]): string[] {
  const files = new Set(changes.map((change) => change.path));
  const missing = new Set<string>();
  for (const change of changes) {
    let dir = path.dirname(change.path);
    while (true) {
      if (files.has(dir)) throw new Error(`A patch target is also used as a parent directory: ${dir}`);
      const stat = lstatIfPresent(dir);
      if (stat) {
        if (!stat.isDirectory()) throw new Error(`Patch parent is not a directory: ${dir}`);
        break;
      }
      missing.add(dir);
      dir = path.dirname(dir);
    }
    assertUnchanged(change.path, change.before);
  }
  return [...missing].sort((a, b) => a.length - b.length);
}

interface StagedChange {
  change: FileChange;
  dir: string;
  backup: string;
  installed?: fs.Stats;
}

const message = (err: unknown): string => err instanceof Error ? err.message : String(err);

/** Stage new contents adjacent to each target. Roll back committed paths on I/O failure. */
export function commitChanges(changes: FileChange[], directories: string[]): void {
  const created: string[] = [];
  const staged: StagedChange[] = [];
  const applied: StagedChange[] = [];
  const preserve = new Set<string>();
  try {
    for (const dir of directories) {
      fs.mkdirSync(dir);
      created.push(dir);
    }
    for (const change of changes) {
      const dir = fs.mkdtempSync(path.join(path.dirname(change.path), ".local-code-mcp-patch-"));
      const item: StagedChange = { change, dir, backup: path.join(dir, "original") };
      staged.push(item);
      if (change.after !== undefined) {
        const mode = change.mode ?? (change.before ? change.before.mode & 0o777 : undefined);
        const incoming = path.join(dir, "incoming");
        fs.writeFileSync(incoming, change.after, { flag: "wx", mode: mode ?? 0o644 });
        if (mode !== undefined) fs.chmodSync(incoming, mode);
      }
    }
    for (const item of staged) {
      const { change, dir, backup } = item;
      assertUnchanged(change.path, change.before);
      if (change.before) {
        fs.linkSync(change.path, backup);
        const saved = fs.lstatSync(backup);
        if (!sameFile(saved, change.before)) throw new Error(`Path changed while staging backup: ${change.path}`);
      }
      if (change.after === undefined) {
        fs.unlinkSync(change.path);
      } else {
        const incoming = path.join(dir, "incoming");
        item.installed = fs.lstatSync(incoming);
        if (change.before) fs.renameSync(incoming, change.path);
        else fs.linkSync(incoming, change.path);
      }
      applied.push(item);
    }
  } catch (err) {
    const recoveryErrors: string[] = [];
    for (const item of applied.reverse()) {
      const { change, installed, backup } = item;
      try {
        if (installed) {
          const current = lstatIfPresent(change.path);
          if (!current || !sameFile(current, installed)) {
            throw new Error("The written file changed during rollback.");
          }
          if (change.before) fs.renameSync(backup, change.path);
          else fs.unlinkSync(change.path);
        } else {
          fs.linkSync(backup, change.path);
        }
      } catch (rollbackError) {
        preserve.add(item.dir);
        const saved = change.before ? ` Backup: ${backup}.` : "";
        recoveryErrors.push(`${change.path}: ${message(rollbackError)}${saved}`);
      }
    }
    const result = recoveryErrors.length
      ? `Rollback incomplete:\n${recoveryErrors.join("\n")}`
      : "No file changes were kept.";
    throw new Error(`Patch commit failed: ${message(err)}\n${result}`);
  } finally {
    for (const { dir } of staged) {
      if (preserve.has(dir)) continue;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Staging directories are private and a cleanup error cannot undo a successful commit.
      }
    }
    for (const dir of created.reverse()) {
      try {
        fs.rmdirSync(dir);
      } catch {
        // A successful commit or another process may have populated this directory.
      }
    }
  }
}
