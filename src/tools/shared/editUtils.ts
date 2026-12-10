const QUOTE_MAP: Record<string, string> = {
  "\u201c": '"',
  "\u201d": '"',
  "\u2018": "'",
  "\u2019": "'",
  "\u2013": "-",
  "\u2014": "-",
};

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
    normalized += QUOTE_MAP[ch] ?? ch;
    map.push(i);
  }
  return { normalized, map };
}

function findExactOccurrences(haystack: string, needle: string): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = [];
  if (!needle) return out;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    out.push({ start: index, end: index + needle.length });
    index = haystack.indexOf(needle, index + needle.length);
  }
  return out;
}

function findOccurrences(haystack: string, needle: string): Array<{ start: number; end: number }> {
  const exact = findExactOccurrences(haystack, needle);
  if (exact.length > 0) return exact;

  // Retry with CRLF / curly-quote normalization, mapping back to original indices.
  const h = normalizeForMatch(haystack);
  const n = normalizeForMatch(needle).normalized;
  return findExactOccurrences(h.normalized, n).map(({ start, end }) => {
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
}

export function applyEdit(text: string, edit: TextEdit, filePath: string): { text: string; result: AppliedEdit } {
  if (edit.targetContent === "") {
    throw new EditError("TargetContent must not be empty. Use write_to_file to create a new file.");
  }
  const offsets = lineStartOffsets(text);
  const totalLines = offsets.length;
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
  const occurrences = findOccurrences(slice, edit.targetContent);

  if (occurrences.length === 0) {
    throw new EditError(
      `TargetContent was not found in ${filePath} between lines ${startLine}-${endLine}. Read the file with view_file and copy the exact text (including indentation).`
    );
  }
  if (occurrences.length > 1 && !edit.allowMultiple) {
    throw new EditError(
      `TargetContent occurs ${occurrences.length} times in ${filePath} between lines ${startLine}-${endLine}. Include more surrounding context, narrow StartLine/EndLine, or set AllowMultiple=true.`
    );
  }

  const eol = detectEol(text);
  const replacement = edit.replacementContent.replace(/\r?\n/g, eol);
  const selected = edit.allowMultiple ? occurrences : [occurrences[0]!];
  const sortedAsc = [...selected].sort((a, b) => a.start - b.start);

  let newSlice = slice;
  for (const { start, end } of [...sortedAsc].reverse()) {
    newSlice = newSlice.slice(0, start) + replacement + newSlice.slice(end);
  }

  const newText = text.slice(0, rangeStart) + newSlice + text.slice(rangeEnd);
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
