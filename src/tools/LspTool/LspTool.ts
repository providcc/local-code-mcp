import fs from "node:fs";
import { pathToFileURL } from "node:url";
import type { Position, ServerCapabilities } from "vscode-languageserver-protocol";
import { z } from "zod";
import { buildTool, textResult } from "../../Tool.js";
import { resolveLspTarget } from "../../lsp/servers.js";
import { decodeText, formatBytes, looksBinary } from "../../utils/file.js";
import { buildChildEnv } from "../../utils/shell.js";
import { clipLines } from "../../utils/text.js";
import { formatDiagnosticLine } from "../shared/editDiagnostics.js";
import { formatHover, formatLspResults, lspResults, visibleCallItem } from "./results.js";

const operations = ["goToDefinition", "findReferences", "hover", "documentSymbol", "workspaceSymbol",
  "goToImplementation", "prepareCallHierarchy", "incomingCalls", "outgoingCalls", "diagnostics"] as const;
type Operation = typeof operations[number];
type StandardOperation = Exclude<Operation, "diagnostics">;

const methods: Record<StandardOperation, [string, keyof ServerCapabilities]> = {
  goToDefinition: ["textDocument/definition", "definitionProvider"],
  findReferences: ["textDocument/references", "referencesProvider"],
  hover: ["textDocument/hover", "hoverProvider"],
  documentSymbol: ["textDocument/documentSymbol", "documentSymbolProvider"],
  workspaceSymbol: ["workspace/symbol", "workspaceSymbolProvider"],
  goToImplementation: ["textDocument/implementation", "implementationProvider"],
  prepareCallHierarchy: ["textDocument/prepareCallHierarchy", "callHierarchyProvider"],
  incomingCalls: ["callHierarchy/incomingCalls", "callHierarchyProvider"],
  outgoingCalls: ["callHierarchy/outgoingCalls", "callHierarchyProvider"],
};

function needsPosition(operation: Operation): boolean {
  return operation !== "documentSymbol" && operation !== "workspaceSymbol" && operation !== "diagnostics";
}

function readDocument(file: string, limit: number): string {
  const stat = fs.statSync(file);
  if (!stat.isFile()) throw new Error(`Not a regular file: ${file}`);
  if (stat.size > limit) throw new Error(`File is too large for LSP (${formatBytes(stat.size)} > ${formatBytes(limit)}).`);
  const buffer = fs.readFileSync(file);
  if (looksBinary(buffer)) throw new Error(`LSP requires a text file: ${file}`);
  return decodeText(buffer);
}

export const LspTool = buildTool({
  name: "lsp",
  title: "Language server",
  description: `Queries an installed language server for definitions, references, hover information, symbols,
implementations, call hierarchy and diagnostics. Reuses the server for the detected project. FilePath selects a
language and workspace. Line and Character are 1-based, with Character measured in UTF-16 code units, as in the
editor. Provide both for position-based operations. Use Query to filter workspaceSymbol.
Args: Operation, FilePath, Line?, Character?, Query?, WorkspaceRoot?, MaxResults?.`,
  inputSchema: {
    Operation: z.enum(operations).describe("The language server operation."),
    FilePath: z.string().min(1).describe("Absolute or relative path to the file that selects the language and project."),
    Line: z.number().int().min(1).optional().describe("1-based line for a position-based operation."),
    Character: z.number().int().min(1).optional().describe("1-based UTF-16 character offset for a position-based operation."),
    Query: z.string().optional().describe("Optional symbol search query for workspaceSymbol."),
    WorkspaceRoot: z.string().min(1).optional().describe("Optional project directory containing FilePath. Defaults to the detected project."),
    MaxResults: z.number().int().min(1).max(500).optional().describe("Maximum results to return. Defaults to 50."),
  },
  validateInput({ Operation, Line, Character, Query }) {
    if (needsPosition(Operation) && (Line === undefined || Character === undefined)) {
      return { result: false, message: `${Operation} requires both Line and Character.` };
    }
    if (Query !== undefined && Operation !== "workspaceSymbol") {
      return { result: false, message: "Query is used by workspaceSymbol." };
    }
    return { result: true };
  },
  async call({ Operation, FilePath, Line, Character, Query, WorkspaceRoot, MaxResults }, ctx) {
    await ctx.ensureShellEnv();
    const file = ctx.policy.resolve(FilePath, { mustExist: true });
    if (!fs.statSync(file).isFile()) throw new Error(`Not a regular file: ${file}`);
    const root = WorkspaceRoot ? ctx.policy.resolve(WorkspaceRoot, { mustExist: true }) : undefined;
    const target = resolveLspTarget(file, root, ctx.config.lspServers, ctx.policy, buildChildEnv());
    const uri = pathToFileURL(file).href;
    const textDocument = { uri };

    if (Operation === "diagnostics") {
      const text = readDocument(file, ctx.config.maxReadBytes);
      const diagnostics = (await ctx.lsp.collectDiagnostics(target, uri, text, { waitMs: 2500 })) ?? [];
      const header = `diagnostics via ${target.server.id}`;
      if (diagnostics.length === 0) return textResult(`${header}\nNo diagnostics.`);
      const limit = MaxResults ?? 50;
      const formatted = diagnostics.slice(0, limit).map((diag) => formatDiagnosticLine(file, diag));
      if (diagnostics.length > limit) {
        formatted.push(`... ${diagnostics.length - limit} more diagnostic(s)`);
      }
      const footer = "\n... [diagnostics truncated to output budget]";
      const budget = Math.max(200, ctx.config.maxOutputChars - header.length - footer.length - 1);
      const clipped = clipLines(formatted.join("\n"), budget);
      return textResult(`${header}\n${clipped.text}${clipped.truncated ? footer : ""}`);
    }

    return await ctx.lsp.run(target, async (client, deadline) => {
      const [method, capability] = methods[Operation];
      if (!client.supports(capability)) throw new Error(`${target.server.id} does not support ${Operation}.`);
      const text = readDocument(file, ctx.config.maxReadBytes);
      const lines = text.split(/\r\n|\n|\r/);
      const end = { line: lines.length - 1, character: lines.at(-1)!.length };
      let position: Position | undefined;
      if (needsPosition(Operation) && Line !== undefined && Character !== undefined) {
        if (Line > lines.length || Character > lines[Line - 1]!.length + 1) {
          throw new Error(`Position ${Line}:${Character} is outside ${file}.`);
        }
        position = { line: Line - 1, character: Character - 1 };
      }
      await client.syncDocument(uri, target.languageId, text, end);

      let result: unknown;
      const params = { textDocument, position };
      if (Operation === "incomingCalls" || Operation === "outgoingCalls") {
        const prepared = await client.request<unknown>(methods.prepareCallHierarchy[0], params, deadline);
        const item = visibleCallItem(prepared, ctx.policy);
        if (item) result = await client.request<unknown>(method, { item }, deadline);
      } else {
        const request = Operation === "workspaceSymbol" ? { query: Query ?? "" } :
          Operation === "documentSymbol" ? { textDocument } :
          Operation === "findReferences" ? { ...params, context: { includeDeclaration: true } } : params;
        result = await client.request<unknown>(method, request, deadline);
      }

      const header = `${Operation} via ${target.server.id}`;
      const budget = ctx.config.maxOutputChars - header.length - 1;
      const output = Operation === "hover" ? formatHover(result, budget) :
        formatLspResults(lspResults(Operation, result, ctx.policy, uri), MaxResults ?? 50, budget);
      return textResult(`${header}\n${output || "No results."}`);
    });
  },
});
