import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { Range, type Position } from "vscode-languageserver-protocol";
import type { PathPolicy } from "../../utils/pathPolicy.js";
import { truncateMiddle } from "../../utils/text.js";

export function lspObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function lspList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : value == null ? [] : [value];
}

function displayPosition({ line, character }: Position): Position {
  return { line: line + 1, character: character + 1 };
}

function displayRange(value: unknown): { start: Position; end: Position } | undefined {
  if (!Range.is(value)) return undefined;
  return { start: displayPosition(value.start), end: displayPosition(value.end) };
}

function allowedFile(uri: unknown, policy: PathPolicy): string | undefined {
  if (typeof uri !== "string") return undefined;
  try {
    const file = fileURLToPath(uri);
    if (policy.isDeniedPath(file)) return undefined;
    const real = fs.realpathSync(file);
    if (policy.isAllowedPath(real)) return real;
  } catch {
    // Virtual and unavailable documents cannot be opened with view_file.
  }
  return undefined;
}

function location(value: unknown, policy: PathPolicy): Record<string, unknown> | undefined {
  const item = lspObject(value);
  if (!item) return undefined;
  const file = allowedFile(item.targetUri ?? item.uri, policy);
  if (!file) return undefined;
  const range = displayRange(item.targetSelectionRange ?? item.targetRange ?? item.selectionRange ?? item.range);
  return { path: file, ...(range ? { range } : {}) };
}

function symbol(value: unknown, policy: PathPolicy, fallbackUri?: string, parent?: string): Record<string, unknown> | undefined {
  const item = lspObject(value);
  if (typeof item?.name !== "string") return undefined;
  const where = location(item.location ?? { ...item, uri: item.uri ?? fallbackUri }, policy);
  if (!where) return undefined;
  return {
    name: item.name,
    kind: typeof item.kind === "number" ? item.kind : undefined,
    detail: typeof item.detail === "string" ? item.detail : undefined,
    containerName: typeof item.containerName === "string" ? item.containerName : parent,
    ...where,
  };
}

function* symbols(value: unknown, policy: PathPolicy, uri?: string, parent?: string, depth = 0): Iterable<Record<string, unknown>> {
  for (const item of lspList(value)) {
    const found = symbol(item, policy, uri, parent);
    if (found) yield found;
    const node = lspObject(item);
    if (node?.children && depth < 32) {
      yield* symbols(node.children, policy, uri, typeof node.name === "string" ? node.name : parent, depth + 1);
    }
  }
}

export function visibleCallItem(items: unknown, policy: PathPolicy): unknown {
  return lspList(items).find((item) => symbol(item, policy) !== undefined);
}

export function* lspResults(
  operation: string,
  value: unknown,
  policy: PathPolicy,
  documentUri: string
): Iterable<Record<string, unknown>> {
  if (operation === "documentSymbol" || operation === "workspaceSymbol") {
    yield* symbols(value, policy, operation === "documentSymbol" ? documentUri : undefined);
    return;
  }
  for (const raw of lspList(value)) {
    if (operation === "prepareCallHierarchy") {
      const found = symbol(raw, policy);
      if (found) yield found;
    } else if (operation === "incomingCalls" || operation === "outgoingCalls") {
      const call = lspObject(raw);
      const found = symbol(operation === "incomingCalls" ? call?.from : call?.to, policy);
      if (found) {
        const ranges = lspList(call?.fromRanges).map(displayRange).filter(Boolean);
        yield { ...found, fromRanges: ranges };
      }
    } else {
      const found = location(raw, policy);
      if (found) yield found;
    }
  }
}

export function formatHover(value: unknown, budget: number): string {
  const sections = lspList(lspObject(value)?.contents).flatMap((item) => {
    if (typeof item === "string") return [item];
    const section = lspObject(item);
    if (typeof section?.value !== "string") return [];
    return [typeof section.language === "string"
      ? `\`\`\`${section.language}\n${section.value}\n\`\`\``
      : section.value];
  });
  return truncateMiddle(sections.join("\n\n"), budget, "hover");
}

export function formatLspResults(
  items: Iterable<Record<string, unknown>>,
  maxResults: number,
  budget: number
): string {
  const output: string[] = [];
  const notice = "\n... [LSP results truncated]";
  let remaining = budget - notice.length;
  for (const item of items) {
    const line = JSON.stringify(item);
    if (output.length === maxResults || line.length + 1 > remaining) {
      if (output.length === 0) output.push(truncateMiddle(line, Math.max(1, remaining), "LSP result"));
      return output.join("\n") + notice;
    }
    output.push(line);
    remaining -= line.length + 1;
  }
  return output.join("\n");
}
