import { buildTool, errorResult, textResult } from "../../Tool.js";
import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_LIMITS } from "../../constants/version.js";
import { grepSearch } from "../../utils/grep.js";
import { clipLines } from "../../utils/text.js";

export const GrepSearchTool = buildTool({
  name: "grep_search",
  title: "Grep search",
  description: `Searches file contents for text or a regular expression and returns filename, line number and
matching lines in a directory or file. Uses
ripgrep when available (respects .gitignore, skips hidden files), otherwise a built-in scanner.
CaseInsensitive defaults to true, IsRegex to false. Hidden files are skipped unless IncludeHidden
is true. Results are capped (default ${DEFAULT_LIMITS.grepLimit}) and clipped to the output budget.
Args: SearchPath, Query, CaseInsensitive?, IsRegex?, IncludePattern?, ExcludePattern?, MaxResults?,
ContextLines?, IncludeHidden?.`,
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
    IncludeHidden: z.boolean().optional().describe("Search dotfiles and dot-directories. Default false."),
  },
  async call(
    { SearchPath, Query, CaseInsensitive, IsRegex, IncludePattern, ExcludePattern, MaxResults, ContextLines, IncludeHidden },
    ctx
  ) {
    await ctx.ensureShellEnv();
    const root = ctx.policy.resolve(SearchPath, { mustExist: true });
    const stat = fs.statSync(root);
    if (!stat.isFile() && !stat.isDirectory()) throw new Error(`SearchPath is not a file or directory: ${root}`);

    const restricted = ctx.policy.denyGlobs.length > 0 ||
      ctx.policy.roots.some((allowed) => allowed !== path.parse(allowed).root);
    const result = await grepSearch({
      root,
      query: Query,
      isRegex: IsRegex ?? false,
      caseInsensitive: CaseInsensitive ?? true,
      ...(IncludePattern ? { include: IncludePattern } : {}),
      ...(ExcludePattern ? { exclude: ExcludePattern } : {}),
      ...(restricted ? { isPathAllowed: (p: string) => ctx.policy.isSearchPathAllowed(p) } : {}),
      maxResults: MaxResults ?? DEFAULT_LIMITS.grepLimit,
      contextLines: ContextLines ?? 0,
      includeHidden: IncludeHidden ?? false,
    });

    if (result.note === "rg-error") {
      return errorResult(`grep_search failed (rg): ${result.output}`);
    }
    if (result.note === "regex-error") {
      return errorResult(`Invalid regular expression: ${result.output}`);
    }

    const header = [
      `${result.output ? "Matches" : "No matches"} for ${IsRegex ? "regex" : "text"} ${JSON.stringify(Query)} in ${root}`,
      `engine: ${result.engine}${result.note ? ` (${result.note})` : ""}`,
    ].join("\n");
    if (!result.output) return textResult(header);
    const footerNote = "\n... [results truncated; narrow the query, path or use MaxResults]";
    const budget = Math.max(1000, ctx.config.maxOutputChars - header.length - footerNote.length - 2);
    const clipped = clipLines(result.output, budget);
    const truncated = clipped.truncated || result.truncated;
    return textResult(`${header}\n${clipped.text}${truncated ? footerNote : ""}`);
  },
});
