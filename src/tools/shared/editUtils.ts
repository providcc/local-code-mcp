/**
 * One-to-one look-alike normalization, mirroring OpenCode's edit matcher:
 * typographic quotes, dashes and exotic spaces collapse to their ASCII form.
 */
const LOOKALIKE_MAP: Record<string, string> = {
  "\u2018": "'",
  "\u2019": "'",
  "\u201a": "'",
  "\u201b": "'",
  "\u201c": '"',
  "\u201d": '"',
  "\u201e": '"',
  "\u201f": '"',
  "\u2010": "-",
  "\u2011": "-",
  "\u2012": "-",
  "\u2013": "-",
  "\u2014": "-",
  "\u2015": "-",
  "\u2212": "-",
  "\u00a0": " ",
  "\u2002": " ",
  "\u2003": " ",
  "\u2004": " ",
  "\u2005": " ",
  "\u2006": " ",
  "\u2007": " ",
  "\u2008": " ",
  "\u2009": " ",
  "\u200a": " ",
  "\u202f": " ",
  "\u205f": " ",
  "\u3000": " ",
};

interface MatchRange {
  start: number;
  end: number;
}

export class EditError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EditError";
  }
}

export interface TextEdit {
  startLine?: number;
  endLine?: number;
  targetContent: string;
  replacementContent: string;
  allowMultiple?: boolean;
}

export interface AppliedEdit {
  occurrences: number;
  rangeStartLine: number;
  rangeEndLine: number;
  newStartLine: number;
  newEndLine: number;
  lineDelta: number;
  snippet: string;
}

export function lineStartOffsets(text: string): number[] {
  const offsets = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") offsets.push(i + 1);
  return offsets;
}

export function lineNumberAt(offsets: number[], index: number): number {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (offsets[mid]! <= index) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

export function detectEol(text: string): "\n" | "\r\n" {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/(?<!\r)\n/g) ?? []).length;
  return crlf > lf ? "\r\n" : "\n";
}

/** Collapse typographic look-alikes to ASCII without tracking indices. */
export function normalizeLookalikes(text: string): string {
  let normalized = "";
  for (const ch of text) normalized += LOOKALIKE_MAP[ch] ?? ch;
  return normalized;
}

export function normalizeForMatch(text: string): { normalized: string; map: number[] } {
  let normalized = "";
  const map: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\r") {
      normalized += "\n";
      map.push(i);
      if (text[i + 1] === "\n") i += 1;
      continue;
    }
    normalized += LOOKALIKE_MAP[ch] ?? ch;
    map.push(i);
  }
  return { normalized, map };
}

function findExactOccurrences(haystack: string, needle: string): MatchRange[] {
  const out: MatchRange[] = [];
  if (!needle) return out;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    out.push({ start: index, end: index + needle.length });
    index = haystack.indexOf(needle, index + needle.length);
  }
  return out;
}

/**
 * Last-resort matcher: compares line by line, ignoring trailing whitespace.
 * Like OpenCode's edit tool, it only accepts contiguous lines and rejects
 * overlapping candidates, so a match always maps to one clean region.
 */
function findLineOccurrences(haystack: string, needle: string): MatchRange[] {
  const search = needle.replace(/\r\n/g, "\n");
  const trailingNewline = search.endsWith("\n");
  const expected = search.split("\n");
  if (trailingNewline) expected.pop();
  if (expected.length === 0) return [];

  const offsets = lineStartOffsets(haystack);
  const lines: Array<{ start: number; end: number; contentEnd: number; text: string; newline: boolean }> = [];
  for (let i = 0; i < offsets.length; i++) {
    const start = offsets[i]!;
    const end = i + 1 < offsets.length ? offsets[i + 1]! : haystack.length;
    if (start === end && start === haystack.length && i === offsets.length - 1 && lines.length > 0) continue;
    const raw = haystack.slice(start, end);
    const newline = raw.endsWith("\n");
    const text = raw.replace(/\r?\n$/, "");
    lines.push({ start, end, contentEnd: start + text.length, text, newline });
  }

  const key = (line: string): string => normalizeForMatch(line).normalized.trimEnd();
  const wanted = expected.map(key);
  const found: MatchRange[] = [];
  for (let index = 0; index + wanted.length <= lines.length; index++) {
    let ok = true;
    for (let lineIndex = 0; lineIndex < wanted.length; lineIndex++) {
      if (key(lines[index + lineIndex]!.text) !== wanted[lineIndex]) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    const last = lines[index + wanted.length - 1]!;
    if (trailingNewline && !last.newline) continue;
    const candidate = {
      start: lines[index]!.start,
      end: trailingNewline ? last.end : last.contentEnd,
    };
    if (found.some((match) => match.end > candidate.start && match.start < candidate.end)) continue;
    found.push(candidate);
  }
  return found;
}

function findOccurrences(haystack: string, needle: string, exactOnly = false): MatchRange[] {
  const exact = findExactOccurrences(haystack, needle);
  if (exact.length > 0 || exactOnly) return exact;

  // Retry with CRLF / look-alike normalization, mapping back to original indices.
  const h = normalizeForMatch(haystack);
  const n = normalizeForMatch(needle).normalized;
  const normalized = findExactOccurrences(h.normalized, n).map(({ start, end }) => {
    let originalStart = h.map[start] ?? 0;
    let originalEnd = end - 1 < h.map.length ? (h.map[end - 1] ?? 0) + 1 : haystack.length;
    // Include the other half of a CRLF pair when a match boundary splits it.
    if (originalStart > 0 && haystack[originalStart] === "\n" && haystack[originalStart - 1] === "\r") {
      originalStart -= 1;
    }
    if (originalEnd < haystack.length && haystack[originalEnd - 1] === "\r" && haystack[originalEnd] === "\n") {
      originalEnd += 1;
    }
    return { start: originalStart, end: originalEnd };
  });
  if (normalized.length > 0) return normalized;

  // Final tier: same lines, ignoring trailing whitespace.
  return findLineOccurrences(haystack, needle);
}

const HINT_LINES = 12;
const HINT_LINE_CHARS = 200;

/**
 * A short recovery hint for a missed TargetContent, mirroring OpenCode's
 * edit-miss hints: the replacement may already be applied, or the nearest
 * matching lines are shown numbered like view_file output.
 */
function editMissHint(text: string, edit: TextEdit): string {
  const replacement = edit.replacementContent.replace(/\r\n/g, "\n");
  if (replacement.trim().length >= 20) {
    const haystack = normalizeForMatch(text).normalized;
    const needle = normalizeForMatch(replacement).normalized;
    if (haystack.includes(needle)) return "ReplacementContent already appears in the file, so this edit may already be applied.";
  }

  const key = (line: string): string => normalizeForMatch(line).normalized.replace(/\s+/g, " ").trim();
  const distinct = (line: string): boolean => /[\p{L}\p{N}]/u.test(line);
  const lines = text.split(/\r?\n/);
  const search = edit.targetContent.replace(/\r\n/g, "\n").split("\n");
  const positions = new Map<string, number[]>();
  lines.forEach((line, index) => {
    const value = key(line);
    if (!distinct(value)) return;
    const found = positions.get(value);
    if (found) found.push(index);
    else positions.set(value, [index]);
  });
  const votes = new Map<number, number>();
  const wanted = search.filter((line, offset) => {
    const value = key(line);
    if (!distinct(value)) return false;
    for (const index of positions.get(value) ?? []) votes.set(index - offset, (votes.get(index - offset) ?? 0) + 1);
    return true;
  }).length;
  const best = [...votes].reduce((top, vote) => (vote[1] > top[1] ? vote : top), [0, 0] as [number, number]);
  if (best[1] === 0 || best[1] * 2 < wanted) return "";
  const start = best[0];
  const matched = search.flatMap((line, offset) => {
    const value = key(line);
    const index = start + offset;
    return value !== "" && index >= 0 && index < lines.length && key(lines[index]!) === value ? [index] : [];
  });
  if (matched.length === 0) return "";
  const from = matched[0]!;
  const to = Math.min(matched.at(-1)! + 1, from + HINT_LINES);
  const shown = lines
    .slice(from, to)
    .map((line, index) => `${from + index + 1}\u2192${line.length > HINT_LINE_CHARS ? `${line.slice(0, HINT_LINE_CHARS)}\u2026` : line}`);
  return ["The closest lines in the file:", ...shown].join("\n");
}

export function applyEdit(text: string, edit: TextEdit, filePath: string): { text: string; result: AppliedEdit } {
  if (edit.targetContent === "") {
    throw new EditError("TargetContent must not be empty. Use write_to_file to create a new file.");
  }
  if (edit.targetContent === edit.replacementContent) {
    throw new EditError("No changes to apply: TargetContent and ReplacementContent are identical.");
  }
  const offsets = lineStartOffsets(text);
  const totalLines = text.endsWith("\n") && offsets.length > 1 ? offsets.length - 1 : offsets.length;
  const startLine = edit.startLine ?? 1;
  const endLine = edit.endLine ?? totalLines;
  if (startLine < 1 || startLine > totalLines) {
    throw new EditError(`StartLine ${startLine} is out of range (file has ${totalLines} lines).`);
  }
  if (endLine < startLine) throw new EditError(`EndLine (${endLine}) must be >= StartLine (${startLine}).`);
  if (endLine > totalLines) {
    throw new EditError(`EndLine ${endLine} is out of range (file has ${totalLines} lines).`);
  }

  const rangeStart = offsets[startLine - 1]!;
  const rangeEnd = endLine < offsets.length ? offsets[endLine]! : text.length;
  const slice = text.slice(rangeStart, rangeEnd);
  // Strings that differ only in \r ask to change the line endings themselves,
  // so they must match and apply to the exact bytes.
  const endingsOnly =
    edit.targetContent.replace(/\r/g, "") === edit.replacementContent.replace(/\r/g, "");
  const occurrences = findOccurrences(slice, edit.targetContent, endingsOnly);

  if (occurrences.length === 0) {
    const outside = startLine > 1 || endLine < totalLines ? findOccurrences(text, edit.targetContent, endingsOnly) : [];
    if (outside.length > 0) {
      const lines = outside.map((match) => lineNumberAt(offsets, match.start)).join(", ");
      throw new EditError(
        `TargetContent was not found in ${filePath} between lines ${startLine}-${endLine}, but it appears at line(s) ${lines}. Widen StartLine/EndLine or omit them.`
      );
    }
    const hint = editMissHint(text, edit);
    throw new EditError(
      `TargetContent was not found in ${filePath} between lines ${startLine}-${endLine}. Read the file with view_file and copy the exact text (including indentation).${hint ? `\n\n${hint}` : ""}`
    );
  }
  if (occurrences.length > 1 && !edit.allowMultiple) {
    throw new EditError(
      `TargetContent occurs ${occurrences.length} times in ${filePath} between lines ${startLine}-${endLine}. Include more surrounding context, narrow StartLine/EndLine, or set AllowMultiple=true.`
    );
  }

  // Keep the matched region's line endings so mixed-ending files are not
  // rewritten to one global style.
  const eol = slice.includes("\n") ? detectEol(slice) : detectEol(text);
  const replacement = endingsOnly ? edit.replacementContent : edit.replacementContent.replace(/\r?\n/g, eol);
  const selected = edit.allowMultiple ? occurrences : [occurrences[0]!];
  const sortedAsc = [...selected].sort((a, b) => a.start - b.start);

  let newSlice = slice;
  for (const { start, end } of [...sortedAsc].reverse()) {
    newSlice = newSlice.slice(0, start) + replacement + newSlice.slice(end);
  }

  const newText = text.slice(0, rangeStart) + newSlice + text.slice(rangeEnd);
  if (newText === text) {
    throw new EditError(
      endingsOnly
        ? `No changes to apply: ${filePath} already has those line endings.`
        : `No changes to apply: the edit leaves ${filePath} unchanged. Line endings follow the file; to change them, write \\r explicitly in TargetContent or ReplacementContent.`
    );
  }
  const newOffsets = lineStartOffsets(newText);

  const firstEditOffset = rangeStart + sortedAsc[0]!.start;
  const lengthDelta = newSlice.length - slice.length;
  const lastEditEndOffset = Math.max(firstEditOffset, rangeStart + sortedAsc.at(-1)!.end + lengthDelta);
  const newStartLine = lineNumberAt(newOffsets, firstEditOffset);
  const endProbe =
    lastEditEndOffset > firstEditOffset && newText[lastEditEndOffset - 1] === "\n"
      ? lastEditEndOffset - 1
      : Math.max(firstEditOffset, lastEditEndOffset - 1);
  const newEndLine = Math.max(newStartLine, lineNumberAt(newOffsets, endProbe));
  const lineDelta = newOffsets.length - offsets.length;

  const displayLines = newText.endsWith("\n") && newOffsets.length > 1 ? newOffsets.length - 1 : newOffsets.length;
  const context = 3;
  const from = Math.max(1, newStartLine - context);
  const to = Math.min(displayLines, newEndLine + context);
  const snippetLines: string[] = [];
  for (let n = from; n <= to; n++) {
    const lineStart = newOffsets[n - 1]!;
    const lineEnd = n < newOffsets.length ? newOffsets[n]! : newText.length;
    const marker = n >= newStartLine && n <= newEndLine ? ">" : " ";
    snippetLines.push(`${marker}${String(n).padStart(5)}\u2192${newText.slice(lineStart, lineEnd).replace(/\r?\n$/, "")}`);
  }

  return {
    text: newText,
    result: {
      occurrences: occurrences.length,
      rangeStartLine: startLine,
      rangeEndLine: endLine,
      newStartLine,
      newEndLine,
      lineDelta,
      snippet: snippetLines.join("\n"),
    },
  };
}
