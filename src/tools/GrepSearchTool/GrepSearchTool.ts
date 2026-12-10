import { buildTool, errorResult, textResult } from "../../Tool.js";
import { z } from "zod";
import fs from "node:fs";
import { DEFAULT_LIMITS } from "../../constants/version.js";
import { grepSearch } from "../../utils/grep.js";

export const GrepSearchTool = buildTool({
  name: "grep_search",
  title: "Grep search",
  description: `Searches file contents for text or a regular expression and returns filename, line number and
matching lines. De-sandboxed: search any directory or file, no connected folder needed. Uses
ripgrep when available (respects .gitignore, skips hidden files), otherwise a built-in scanner.
CaseInsensitive defaults to true, IsRegex to false. Results are capped (default ${DEFAULT_LIMITS.grepLimit}).
Args: SearchPath, Query, CaseInsensitive?, IsRegex?, IncludePattern?, ExcludePattern?, MaxResults?, ContextLines?.
Auto-approved, no user confirmation.`,
  inputSchema: {
    SearchPath: z
      .string()
      .min(1)
      .describe("Absolute path to the directory or file to search. May contain environment variables."),
    Query: z.string().min(1).describe("The search term or pattern to look for within files."),
    CaseInsensitive: z.boolean().optional().describe("If true, case-insensitive search. Default true."),
    IsRegex: z
      .boolean()
      .optional()
      .describe("If true, treat Query as a regular expression. If false, literal string. Default false."),
    IncludePattern: z.string().optional().describe("Optional glob filter for file paths, e.g. '*.ts' or 'src/**'."),
    ExcludePattern: z.string().optional().describe("Optional glob of file paths to exclude, e.g. '*.min.js'."),
    MaxResults: z
      .number()
      .int()
      .min(1)
      .max(DEFAULT_LIMITS.grepMaxLimit)
      .optional()
      .describe(`Maximum matching lines (default ${DEFAULT_LIMITS.grepLimit}, max ${DEFAULT_LIMITS.grepMaxLimit}).`),
    ContextLines: z.number().int().min(0).max(10).optional().describe("Lines of context around each match. Default 0."),
  },
  isReadOnly: true,
  isDestructive: false,
  isIdempotent: true,
  openWorld: false,
  async call({ SearchPath, Query, CaseInsensitive, IsRegex, IncludePattern, ExcludePattern, MaxResults, ContextLines }, ctx) {
    const root = ctx.policy.resolve(SearchPath, { mustExist: true });
    const stat = fs.statSync(root);
    if (!stat.isFile() && !stat.isDirectory()) throw new Error(`SearchPath is not a file or directory: ${root}`);

    if (IsRegex) {
      try {
        new RegExp(Query);
      } catch (err) {
        return errorResult(`Invalid regular expression: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const result = await grepSearch({
      root,
      query: Query,
      isRegex: IsRegex ?? false,
      caseInsensitive: CaseInsensitive ?? true,
      ...(IncludePattern ? { include: IncludePattern } : {}),
      ...(ExcludePattern ? { exclude: ExcludePattern } : {}),
      ...(ctx.policy.denyGlobs.length > 0 ? { denyGlobs: ctx.policy.denyGlobs } : {}),
      isDeniedPath: (p) => ctx.policy.isDeniedPath(p),
      maxResults: MaxResults ?? DEFAULT_LIMITS.grepLimit,
      contextLines: ContextLines ?? 0,
    });

    if (result.note === "rg-error") {
      return errorResult(`grep_search failed (rg): ${result.output}`);
    }

    const header = [
      `${result.output ? "Matches" : "No matches"} for ${IsRegex ? "regex" : "text"} ${JSON.stringify(Query)} in ${root}`,
      `engine: ${result.engine}${result.note ? ` (${result.note})` : ""}`,
    ].join("\n");
    if (!result.output) return textResult(header);
    const footer = result.truncated ? "\n... [results truncated; narrow the query, path or use MaxResults]" : "";
    return textResult(`${header}\n${result.output}${footer}`);
  },
});
