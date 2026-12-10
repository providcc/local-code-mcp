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

import { normalizeLookalikes } from "../shared/editUtils.js";

export interface PatchHunk {
  /** Optional "@@ ..." section hint. */
  header?: string;
  oldLines: string[];
  newLines: string[];
  /** 1-based start line, or the preceding line number for an empty range. */
  oldStart?: number;
  newStart?: number;
  oldNoNewline?: boolean;
  newNoNewline?: boolean;
  endOfFile?: boolean;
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
  addMode?: number;
  unified?: boolean;
}

export class PatchParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PatchParseError";
  }
}

function readDiffPath(rawPath: string): string {
  const headerPath = rawPath.split("\t")[0]!;
  const quoted = headerPath.match(/^"((?:[^"\\]|\\.)*)"$/)?.[1];
  if (quoted === undefined) {
    if (!headerPath || headerPath.startsWith('"')) throw new PatchParseError("Invalid diff path.");
    return headerPath;
  }
  const escapes: Record<string, string> = { a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", '"': '"', "\\": "\\" };
  const bytes: Buffer[] = [];
  for (const token of quoted.match(/\\[0-7]{3}|\\.|[^\\]+/g) ?? []) {
    if (!token.startsWith("\\")) bytes.push(Buffer.from(token));
    else if (token.length === 4) bytes.push(Buffer.from([Number.parseInt(token.slice(1), 8)]));
    else if (Object.hasOwn(escapes, token[1]!)) bytes.push(Buffer.from(escapes[token[1]!]!));
    else throw new PatchParseError("Unsupported escape in diff path.");
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(bytes));
}

function stripDiffPrefix(filePath: string, prefix: string): string {
  return filePath.startsWith(prefix) ? filePath.slice(prefix.length) : filePath;
}

export function parsePatch(patch: string): PatchFileChange[] {
  const lines = patch.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  let first = 0;
  while (first < lines.length && lines[first]!.trim() === "") first += 1;
  const head = lines[first]?.trim() ?? "";
  if (head === "*** Begin Patch") return parseCodexPatch(lines, first + 1);
  if (head.startsWith("diff --git ") || head.startsWith("--- ") || head.startsWith("+++ ") || head.startsWith("@@")) {
    return parseUnifiedDiff(lines, first).map((change) => ({ ...change, unified: true }));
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
    if (line === "*** End Patch") {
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
      if (current?.kind !== "update" || current.moveTo || currentHunk) {
        throw new PatchParseError("Move directive must occur once before the hunks of an Update File section.");
      }
      current.moveTo = line.slice("*** Move to: ".length).trim();
      continue;
    }
    if (line === "*** End of File" && currentHunk && !currentHunk.endOfFile) {
      currentHunk.endOfFile = true;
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
    if (currentHunk.endOfFile) throw new PatchParseError("Unexpected content after End of File.");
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

function rangeOffset(start: number, count: number): number {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(count) || (start === 0 && count > 0)) {
    throw new PatchParseError("Invalid unified diff range.");
  }
  return count === 0 ? start : start - 1;
}

const NO_NEWLINE = "\\ No newline at end of file";

function readUnifiedHunk(lines: string[], start: number): { hunk: PatchHunk; next: number } {
  const header = lines[start]!;
  const match = header.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:\s.*)?$/);
  if (!match) throw new PatchParseError(`Invalid hunk header: ${header}`);
  const oldStart = Number(match[1]);
  const newStart = Number(match[3]);
  const oldCount = Number(match[2] ?? 1);
  const newCount = Number(match[4] ?? 1);
  rangeOffset(oldStart, oldCount);
  rangeOffset(newStart, newCount);
  if (oldCount === 0 && newCount === 0) throw new PatchParseError("Empty unified diff hunk.");

  const hunk: PatchHunk = { oldStart, newStart, oldLines: [], newLines: [], addedCount: 0, removedCount: 0 };
  let next = start + 1;
  while (hunk.oldLines.length < oldCount || hunk.newLines.length < newCount) {
    const line = lines[next++];
    const mark = line?.[0];
    if (line === undefined || (mark !== " " && mark !== "-" && mark !== "+")) {
      throw new PatchParseError(`Incomplete hunk: ${header}`);
    }
    const noNewline = lines[next] === NO_NEWLINE;
    if (mark !== "+") {
      if (hunk.oldLines.length === oldCount || hunk.oldNoNewline) {
        throw new PatchParseError(`Unexpected old line in hunk: ${header}`);
      }
      hunk.oldLines.push(line.slice(1));
      if (noNewline) hunk.oldNoNewline = true;
    }
    if (mark !== "-") {
      if (hunk.newLines.length === newCount || hunk.newNoNewline) {
        throw new PatchParseError(`Unexpected new line in hunk: ${header}`);
      }
      hunk.newLines.push(line.slice(1));
      if (noNewline) hunk.newNoNewline = true;
    }
    if (mark === "+") hunk.addedCount! += 1;
    if (mark === "-") hunk.removedCount! += 1;
    if (noNewline) next += 1;
  }
  return { hunk, next };
}

interface DiffMetadata {
  addMode?: number;
  renameFrom?: string;
  renameTo?: string;
  fileHeader?: string;
  emptyChange?: "add" | "delete";
}

function parseUnifiedDiff(lines: string[], start: number): PatchFileChange[] {
  const files: PatchFileChange[] = [];
  let metadata: DiffMetadata = {};
  let hasGitHeader = false;

  const finishMetadata = (): void => {
    const { renameFrom, renameTo, emptyChange, fileHeader, addMode } = metadata;
    if (renameFrom && renameTo) {
      files.push({ path: renameFrom, kind: "update", moveTo: renameTo, hunks: [] });
    } else if (emptyChange && fileHeader) {
      const fileName = fileHeader.match(/^a\/(.+) b\/\1$/)?.[1];
      if (!fileName) throw new PatchParseError("Unsupported empty-file diff header.");
      files.push({ path: fileName, kind: emptyChange, hunks: [], ...(addMode !== undefined ? { addMode } : {}) });
    } else if (hasGitHeader) {
      throw new PatchParseError("Git diff section has no supported file changes.");
    }
    metadata = {};
    hasGitHeader = false;
  };

  let i = start;
  while (i < lines.length) {
    const line = lines[i++]!;
    if (line === "") continue;
    if (line.startsWith("diff --git ")) {
      finishMetadata();
      hasGitHeader = true;
      metadata.fileHeader = line.slice("diff --git ".length);
      continue;
    }
    if (hasGitHeader && /^(new file mode|deleted file mode) 100(644|755)$/.test(line)) {
      metadata.emptyChange = line.startsWith("new") ? "add" : "delete";
      if (metadata.emptyChange === "add") metadata.addMode = Number.parseInt(line.slice(-3), 8);
      continue;
    }
    if (hasGitHeader && /^index [\da-f]+\.\.[\da-f]+(?: 100(?:644|755))?$/.test(line)) continue;
    if (hasGitHeader && /^similarity index \d+%$/.test(line)) continue;
    if (hasGitHeader && line.startsWith("rename from ")) {
      metadata.renameFrom = readDiffPath(line.slice("rename from ".length));
      continue;
    }
    if (hasGitHeader && line.startsWith("rename to ")) {
      metadata.renameTo = readDiffPath(line.slice("rename to ".length));
      continue;
    }
    if (!line.startsWith("--- ") || !lines[i]?.startsWith("+++ ")) {
      throw new PatchParseError(`Unsupported unified diff line: ${line}`);
    }

    const oldPath = readDiffPath(line.slice(4));
    const newPath = readDiffPath(lines[i++]!.slice(4));
    if (oldPath === "/dev/null" && newPath === "/dev/null") throw new PatchParseError("Diff has no file path.");
    const hasPrefixes = hasGitHeader || oldPath === "/dev/null" || newPath === "/dev/null" ||
      (oldPath.startsWith("a/") && newPath.startsWith("b/"));
    const oldClean = hasPrefixes ? stripDiffPrefix(oldPath, "a/") : oldPath;
    const newClean = hasPrefixes ? stripDiffPrefix(newPath, "b/") : newPath;
    const hunks: PatchHunk[] = [];
    let oldEnd = 0;
    let lineDelta = 0;
    while (lines[i]?.startsWith("@@")) {
      const { hunk, next } = readUnifiedHunk(lines, i);
      const oldOffset = rangeOffset(hunk.oldStart!, hunk.oldLines.length);
      const newOffset = rangeOffset(hunk.newStart!, hunk.newLines.length);
      if (oldOffset < oldEnd || oldOffset + lineDelta !== newOffset) {
        throw new PatchParseError("Unified diff hunks overlap or disagree on line positions.");
      }
      oldEnd = oldOffset + hunk.oldLines.length;
      lineDelta += hunk.newLines.length - hunk.oldLines.length;
      hunks.push(hunk);
      i = next;
    }
    if (hunks.length === 0) throw new PatchParseError("Unified file header has no hunks.");

    if (oldPath === "/dev/null") {
      files.push({ path: newClean, kind: "add", hunks, addLines: hunks.flatMap((h) => h.newLines),
        ...(metadata.addMode !== undefined ? { addMode: metadata.addMode } : {}) });
    } else if (newPath === "/dev/null") {
      files.push({ path: oldClean, kind: "delete", hunks });
    } else {
      if (oldClean !== newClean && !(metadata.renameFrom && metadata.renameTo) &&
          !(oldPath.startsWith("a/") && newPath.startsWith("b/"))) {
        throw new PatchParseError("Ambiguous unified diff paths. Use identical paths or an explicit Git rename.");
      }
      if ((metadata.renameFrom && metadata.renameFrom !== oldClean) ||
          (metadata.renameTo && metadata.renameTo !== newClean)) {
        throw new PatchParseError("Git rename metadata disagrees with the file headers.");
      }
      files.push({ path: oldClean, kind: "update", hunks, ...(oldClean !== newClean ? { moveTo: newClean } : {}) });
    }
    metadata = {};
    hasGitHeader = false;
  }
  finishMetadata();
  if (files.length === 0) throw new PatchParseError("Unified diff contains no file changes.");
  return files;
}

type MatchMode = "exact" | "trim-end" | "trim" | "normalized";

interface LocatedHunk {
  index: number;
  fuzzy: MatchMode;
}

function lineMatches(candidate: string, expected: string, mode: MatchMode): boolean {
  if (mode === "exact") return candidate === expected;
  if (mode === "trim-end") return candidate.trimEnd() === expected.trimEnd();
  if (mode === "trim") return candidate.trim() === expected.trim();
  // Last tier: ignore look-alike quotes, dashes and spaces as well as edge whitespace.
  return normalizeLookalikes(candidate.trim()) === normalizeLookalikes(expected.trim());
}

function locateHunk(
  lines: string[],
  oldLines: string[],
  searchFrom: number,
  endOfFile?: boolean
): LocatedHunk | undefined {
  if (oldLines.length === 0) {
    const index = endOfFile ? lines.length : searchFrom;
    return { index, fuzzy: "exact" };
  }
  const maxStart = lines.length - oldLines.length;
  if (maxStart < searchFrom) return undefined;

  for (const mode of ["exact", "trim-end", "trim", "normalized"] as const) {
    for (let index = endOfFile ? maxStart : searchFrom; index <= maxStart; index++) {
      if (oldLines.every((line, offset) => lineMatches(lines[index + offset]!, line, mode))) {
        return { index, fuzzy: mode };
      }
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
  if (hunks.length === 0) return { text: original, added: 0, removed: 0, fuzzyHunks: 0 };
  let hasTrailingNewline = original.endsWith("\n");
  const crlf = (original.match(/\r\n/g) ?? []).length;
  const lf = (original.match(/(?<!\r)\n/g) ?? []).length;
  const eol = crlf > lf ? "\r\n" : "\n";
  let lines = original === "" ? [] : original.split(/\r?\n/);
  if (hasTrailingNewline) lines.pop();

  let searchFrom = 0;
  let added = 0;
  let removed = 0;
  let fuzzyHunks = 0;
  let reachedNewEof = false;

  for (const [hunkIndex, hunk] of hunks.entries()) {
    let located: LocatedHunk | undefined;
    if (hunk.newStart !== undefined) {
      const index = rangeOffset(hunk.newStart, hunk.newLines.length);
      const end = index + hunk.oldLines.length;
      const reachesEnd = end === lines.length;
      const oldEofMatches = hunk.oldLines.length === 0 ||
        Boolean(hunk.oldNoNewline) === (reachesEnd && !hasTrailingNewline);
      if (!reachedNewEof && index >= searchFrom && end <= lines.length && oldEofMatches &&
          (!hunk.newNoNewline || reachesEnd) &&
          hunk.oldLines.every((line, offset) => line === lines[index + offset])) {
        located = { index, fuzzy: "exact" };
        if (reachesEnd) {
          reachedNewEof = Boolean(hunk.newNoNewline);
          hasTrailingNewline = !reachedNewEof;
        }
      }
    } else {
      located = locateHunk(lines, hunk.oldLines, searchFrom, hunk.endOfFile);
    }
    if (!located) {
      throw new PatchParseError(
        `Hunk ${hunkIndex + 1} failed for ${filePath}: expected context not found: "${formatHunkContext(hunk)}"`
      );
    }
    if (located.fuzzy !== "exact") fuzzyHunks += 1;
    lines = [
      ...lines.slice(0, located.index),
      ...hunk.newLines,
      ...lines.slice(located.index + hunk.oldLines.length),
    ];
    searchFrom = located.index + hunk.newLines.length;
    added += hunk.addedCount ?? 0;
    removed += hunk.removedCount ?? 0;
  }

  let text = lines.join(eol);
  if (hasTrailingNewline && lines.length > 0) text += eol;
  return { text, added, removed, fuzzyHunks };
}
