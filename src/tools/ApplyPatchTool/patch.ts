/**
 * Patch parsing and application for the apply_patch tool.
 *
 * Two formats are accepted:
 *  - Codex envelope:  *** Begin Patch / *** Add File: / *** Update File: / *** Move to: /
 *                     *** Delete File: / @@ hunks / *** End Patch
 *  - Unified diff:    diff --git / --- a/x / +++ b/x / @@ -l,s +l,s @@ hunks
 *
 * Every file is applied in memory first; nothing is written unless the whole patch succeeds.
 */

export interface PatchHunk {
  /** Optional "@@ ..." section hint. */
  header?: string;
  oldLines: string[];
  newLines: string[];
  /** 1-based old start line from a unified diff header (a hint for locating the hunk). */
  oldStart?: number;
  /** Count of lines that are genuinely added / removed (context excluded). */
  addedCount?: number;
  removedCount?: number;
}

export interface PatchFileChange {
  path: string;
  kind: "add" | "update" | "delete";
  moveTo?: string;
  hunks: PatchHunk[];
  /** Lines of an added file (kind === "add"). */
  addLines?: string[];
}

export class PatchParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PatchParseError";
  }
}

function stripDiffPrefix(rawPath: string): string {
  const withoutTimestamp = rawPath.split("\t")[0]!.trim();
  if (withoutTimestamp.startsWith("a/") || withoutTimestamp.startsWith("b/")) return withoutTimestamp.slice(2);
  return withoutTimestamp;
}

export function parsePatch(patch: string): PatchFileChange[] {
  const lines = patch.replace(/\r\n/g, "\n").split("\n");
  let first = 0;
  while (first < lines.length && lines[first]!.trim() === "") first += 1;
  const head = lines[first]?.trim() ?? "";
  if (head === "*** Begin Patch") return parseCodexPatch(lines, first + 1);
  if (head.startsWith("diff --git ") || head.startsWith("--- ") || head.startsWith("+++ ") || head.startsWith("@@")) {
    return parseUnifiedDiff(lines, first);
  }
  throw new PatchParseError(
    "Unrecognized patch format. Use a Codex patch (*** Begin Patch ... *** End Patch) or a unified/git diff (---/+++/@@)."
  );
}

function parseCodexPatch(lines: string[], start: number): PatchFileChange[] {
  const files: PatchFileChange[] = [];
  let current: PatchFileChange | undefined;
  let currentHunk: PatchHunk | undefined;
  let sawEnd = false;

  const flush = (): void => {
    if (!current) return;
    files.push(current);
    current = undefined;
    currentHunk = undefined;
  };

  for (let i = start; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "*** End Patch") {
      flush();
      sawEnd = true;
      break;
    }
    if (line.startsWith("*** Add File: ")) {
      flush();
      current = { path: line.slice("*** Add File: ".length).trim(), kind: "add", hunks: [], addLines: [] };
      continue;
    }
    if (line.startsWith("*** Update File: ")) {
      flush();
      current = { path: line.slice("*** Update File: ".length).trim(), kind: "update", hunks: [] };
      continue;
    }
    if (line.startsWith("*** Delete File: ")) {
      flush();
      current = { path: line.slice("*** Delete File: ".length).trim(), kind: "delete", hunks: [] };
      continue;
    }
    if (line.startsWith("*** Move to: ")) {
      if (!current) throw new PatchParseError("Move directive outside of a file section.");
      current.moveTo = line.slice("*** Move to: ".length).trim();
      continue;
    }
    if (line.startsWith("*** ")) throw new PatchParseError(`Unknown patch directive: ${line}`);

    if (!current) {
      if (line.trim() === "") continue;
      throw new PatchParseError(`Unexpected line outside a file section: ${JSON.stringify(line.slice(0, 80))}`);
    }

    if (current.kind === "add") {
      if (line.startsWith("+")) current.addLines!.push(line.slice(1));
      else if (line === "") current.addLines!.push("");
      else throw new PatchParseError(`Add File lines must start with "+": ${JSON.stringify(line.slice(0, 80))}`);
      continue;
    }
    if (current.kind === "delete") {
      if (line.trim() !== "") throw new PatchParseError(`Delete File "${current.path}" cannot contain content lines.`);
      continue;
    }

    if (line.startsWith("@@")) {
      currentHunk = { header: line.slice(2).trim(), oldLines: [], newLines: [], addedCount: 0, removedCount: 0 };
      current.hunks.push(currentHunk);
      continue;
    }
    if (!currentHunk) {
      if (line.trim() === "") continue;
      throw new PatchParseError(`Update hunk for "${current.path}" must start with "@@".`);
    }
    if (line.startsWith("+")) {
      currentHunk.newLines.push(line.slice(1));
      currentHunk.addedCount = (currentHunk.addedCount ?? 0) + 1;
    } else if (line.startsWith("-")) {
      currentHunk.oldLines.push(line.slice(1));
      currentHunk.removedCount = (currentHunk.removedCount ?? 0) + 1;
    } else if (line.startsWith(" ") || line === "") {
      const text = line === "" ? "" : line.slice(1);
      currentHunk.oldLines.push(text);
      currentHunk.newLines.push(text);
    } else {
      throw new PatchParseError(`Invalid hunk line: ${JSON.stringify(line.slice(0, 80))}`);
    }
  }

  if (!sawEnd) throw new PatchParseError("Missing \"*** End Patch\".");
  if (files.length === 0) throw new PatchParseError("Patch contains no file changes.");
  return files;
}

function parseUnifiedDiff(lines: string[], start: number): PatchFileChange[] {
  const files: PatchFileChange[] = [];
  let current: PatchFileChange | undefined;
  let currentHunk: PatchHunk | undefined;
  let oldRemaining = 0;
  let newRemaining = 0;

  const finishHunk = (): void => {
    currentHunk = undefined;
    oldRemaining = 0;
    newRemaining = 0;
  };
  const finishFile = (): void => {
    finishHunk();
    if (current) {
      if (!current.path) {
        throw new PatchParseError("Unified diff section has no file path (binary or unsupported diff header).");
      }
      if (current.kind === "add") {
        current.addLines = current.hunks.flatMap((h) => h.newLines);
      }
      files.push(current);
    }
    current = undefined;
  };

  for (let i = start; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith("\\ No newline")) continue;

    if (line.startsWith("diff --git ")) {
      finishFile();
      current = { path: "", kind: "update", hunks: [] };
      continue;
    }
    if (!currentHunk && current && line.startsWith("rename from ")) {
      current.path = line.slice("rename from ".length).trim();
      continue;
    }
    if (!currentHunk && current && line.startsWith("rename to ")) {
      current.moveTo = line.slice("rename to ".length).trim();
      continue;
    }
    if (line.startsWith("--- ")) {
      if (current && current.hunks.length > 0) finishFile();
      const oldPath = line.slice(4).trim();
      const plus = lines[i + 1];
      if (!plus || !plus.startsWith("+++ ")) throw new PatchParseError(`Expected "+++ " after "${line}".`);
      const newPath = plus.slice(4).trim();
      i += 1;
      if (oldPath === "/dev/null") {
        current = { path: stripDiffPrefix(newPath), kind: "add", hunks: [], addLines: [] };
      } else if (newPath === "/dev/null") {
        current = { path: stripDiffPrefix(oldPath), kind: "delete", hunks: [] };
      } else {
        const oldClean = stripDiffPrefix(oldPath);
        const newClean = stripDiffPrefix(newPath);
        current = {
          path: oldClean,
          kind: "update",
          ...(oldClean !== newClean ? { moveTo: newClean } : {}),
          hunks: [],
        };
      }
      continue;
    }
    if (line.startsWith("@@")) {
      if (!current) throw new PatchParseError("Hunk before file header.");
      const match = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      if (!match) throw new PatchParseError(`Invalid hunk header: ${line}`);
      currentHunk = {
        oldLines: [],
        newLines: [],
        oldStart: Number(match[1]),
        addedCount: 0,
        removedCount: 0,
      };
      oldRemaining = match[2] === undefined ? 1 : Number(match[2]);
      newRemaining = match[4] === undefined ? 1 : Number(match[4]);
      current.hunks.push(currentHunk);
      continue;
    }
    if (!currentHunk) continue; // index lines, mode lines, etc.

    const text = line.length > 0 ? line.slice(1) : "";
    if (line.startsWith("+")) {
      currentHunk.newLines.push(text);
      currentHunk.addedCount = (currentHunk.addedCount ?? 0) + 1;
      newRemaining -= 1;
    } else if (line.startsWith("-")) {
      currentHunk.oldLines.push(text);
      currentHunk.removedCount = (currentHunk.removedCount ?? 0) + 1;
      oldRemaining -= 1;
    } else if (line.startsWith(" ") || line === "") {
      currentHunk.oldLines.push(line === "" ? "" : text);
      currentHunk.newLines.push(line === "" ? "" : text);
      oldRemaining -= 1;
      newRemaining -= 1;
    } else {
      continue; // "\ No newline..." handled above; anything else is metadata.
    }
    if (oldRemaining <= 0 && newRemaining <= 0) finishHunk();
  }
  finishFile();
  if (files.length === 0) throw new PatchParseError("Unified diff contains no file changes.");
  return files;
}

interface LocatedHunk {
  index: number;
  fuzzy: "exact" | "trim-end" | "trim";
}

function lineMatches(candidate: string, expected: string, mode: "exact" | "trim-end" | "trim"): boolean {
  if (mode === "exact") return candidate === expected;
  if (mode === "trim-end") return candidate.trimEnd() === expected.trimEnd();
  return candidate.trim() === expected.trim();
}

function locateHunk(
  lines: string[],
  oldLines: string[],
  searchFrom: number,
  hint?: number
): LocatedHunk | undefined {
  if (oldLines.length === 0) {
    const index = Math.min(Math.max(hint ?? searchFrom, 0), lines.length);
    return { index, fuzzy: "exact" };
  }
  const maxStart = lines.length - oldLines.length;
  if (maxStart < 0) return undefined;

  for (const mode of ["exact", "trim-end", "trim"] as const) {
    // Try the hinted position first, then search forward, then backward.
    const hinted = hint !== undefined ? Math.min(Math.max(hint, searchFrom), maxStart) : undefined;
    const tryAt = (index: number): LocatedHunk | undefined => {
      for (let k = 0; k < oldLines.length; k++) {
        if (!lineMatches(lines[index + k] ?? "", oldLines[k]!, mode)) return undefined;
      }
      return { index, fuzzy: mode };
    };
    if (hinted !== undefined) {
      const hit = tryAt(hinted);
      if (hit) return hit;
    }
    for (let index = searchFrom; index <= maxStart; index++) {
      if (index === hinted) continue;
      const hit = tryAt(index);
      if (hit) return hit;
    }
  }
  return undefined;
}

function formatHunkContext(hunk: PatchHunk): string {
  const first = hunk.oldLines.find((line) => line.trim() !== "") ?? hunk.oldLines[0] ?? "";
  return first.trim().slice(0, 100);
}

export function applyHunksToText(
  original: string,
  hunks: PatchHunk[],
  filePath: string
): { text: string; added: number; removed: number; fuzzyHunks: number } {
  const hasTrailingNewline = original.endsWith("\n");
  const crlf = (original.match(/\r\n/g) ?? []).length;
  const lf = (original.match(/(?<!\r)\n/g) ?? []).length;
  const eol = crlf > lf ? "\r\n" : "\n";
  const lines = original === "" ? [] : original.split(/\r?\n/);
  if (hasTrailingNewline) lines.pop();

  let searchFrom = 0;
  let delta = 0;
  let added = 0;
  let removed = 0;
  let fuzzyHunks = 0;

  for (const [hunkIndex, hunk] of hunks.entries()) {
    const hint = hunk.oldStart !== undefined ? Math.max(0, hunk.oldStart - 1 + delta) : undefined;
    const located = locateHunk(lines, hunk.oldLines, searchFrom, hint);
    if (!located) {
      throw new PatchParseError(
        `Hunk ${hunkIndex + 1} failed for ${filePath}: expected context not found: "${formatHunkContext(hunk)}"`
      );
    }
    if (located.fuzzy !== "exact") fuzzyHunks += 1;
    lines.splice(located.index, hunk.oldLines.length, ...hunk.newLines);
    delta += hunk.newLines.length - hunk.oldLines.length;
    searchFrom = located.index + hunk.newLines.length;
    added += hunk.addedCount ?? 0;
    removed += hunk.removedCount ?? 0;
  }

  let text = lines.join(eol);
  if (hasTrailingNewline && lines.length > 0) text += eol;
  return { text, added, removed, fuzzyHunks };
}
