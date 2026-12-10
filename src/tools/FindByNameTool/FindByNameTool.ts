import { buildTool, textResult } from "../../Tool.js";
import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_LIMITS, VCS_SKIP_DIRS } from "../../constants/version.js";
import { formatBytes } from "../../utils/file.js";
import { globToRegExp } from "../../utils/glob.js";
import { clipLines } from "../../utils/text.js";
import { walkDirectory } from "../../utils/walk.js";

const TypeEnum = z.enum(["file", "directory", "any"]);

export const FindByNameTool = buildTool({
  name: "find_by_name",
  title: "Find by name",
  description: `Searches files and subdirectories under a directory by glob pattern (e.g. "*.pdf", "report*",
"**\/test_*.py"). MaxDepth defaults to 10.
Results are capped (default ${DEFAULT_LIMITS.globLimit}) and include type, size, modification date and
relative path, newest first. VCS metadata directories (.git etc.) are skipped.
Args: SearchDirectory, Pattern, MaxDepth?, Type?, MaxResults?.`,
  inputSchema: {
    SearchDirectory: z
      .string()
      .min(1)
      .describe("Absolute path of the directory to search. May contain environment variables."),
    Pattern: z.string().min(1).describe("Glob pattern to match, e.g. '*.pdf', 'report*', '**/test_*.py'."),
    MaxDepth: z.number().int().min(1).max(64).optional().describe("Maximum search depth. Default 10."),
    Type: TypeEnum.optional().describe("Type filter: 'file', 'directory' or 'any'. Default 'any'."),
    MaxResults: z
      .number()
      .int()
      .min(1)
      .max(DEFAULT_LIMITS.globMaxLimit)
      .optional()
      .describe(`Maximum results (default ${DEFAULT_LIMITS.globLimit}, max ${DEFAULT_LIMITS.globMaxLimit}).`),
  },
  async call({ SearchDirectory, Pattern, MaxDepth, Type, MaxResults }, ctx) {
    await ctx.ensureShellEnvForPath(SearchDirectory);
    const root = ctx.policy.resolve(SearchDirectory, { mustExist: true });
    if (!fs.statSync(root).isDirectory()) throw new Error(`SearchDirectory is not a directory: ${root}`);

    const maxResults = MaxResults ?? DEFAULT_LIMITS.globLimit;
    const scanCap = Math.max(maxResults * 20, 2000);
    const type = Type ?? "any";
    const matchPath = Pattern.includes("/");
    const matcher = globToRegExp(Pattern, { caseInsensitive: true });
    const matches: Array<{ path: string; relative: string; isDirectory: boolean; size: number; mtimeMs: number }> = [];
    let hitScanCap = false;

    const result = walkDirectory(root, {
      maxDepth: MaxDepth ?? 10,
      skipDirNames: VCS_SKIP_DIRS,
      deadline: Date.now() + 20_000,
      shouldEnterDirectory(entry) {
        return !ctx.policy.isDeniedPath(entry.path);
      },
      onEntry(entry) {
        if (ctx.policy.isDeniedPath(entry.path)) return;
        if (type === "file" && entry.isDirectory) return;
        if (type === "directory" && !entry.isDirectory) return;
        const target = matchPath ? entry.relative.split(path.sep).join("/") : entry.name;
        if (!matcher.test(target)) return;
        try {
          const stat = fs.statSync(entry.path);
          matches.push({
            path: entry.path,
            relative: entry.relative,
            isDirectory: entry.isDirectory,
            size: stat.size,
            mtimeMs: stat.mtimeMs,
          });
        } catch {
          return;
        }
        if (matches.length >= scanCap) {
          hitScanCap = true;
          return false;
        }
      },
    });

    matches.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const shown = matches.slice(0, maxResults);
    if (shown.length === 0) {
      return textResult(`No matches for "${Pattern}" under ${root}${result.stopped ? " (search stopped early)" : ""}.`);
    }
    const lines = shown.map((m) => {
      const date = new Date(m.mtimeMs).toISOString().replace("T", " ").slice(0, 19);
      return m.isDirectory
        ? `[DIR]  ${m.relative}/  ${date}`
        : `[FILE] ${m.relative}  ${formatBytes(m.size)}  ${date}`;
    });
    const more = matches.length > shown.length || hitScanCap || result.stopped;
    const notice = more
      ? `\n... showing newest ${shown.length} of ${matches.length}${hitScanCap || result.stopped ? "+" : ""} match(es); narrow the pattern or path.`
      : "";
    const header = `Found ${shown.length} match(es) for "${Pattern}" under ${root}:`;
    const budget = Math.max(1000, ctx.config.maxOutputChars - header.length - notice.length - 2);
    const clipped = clipLines(lines.join("\n"), budget);
    const clipNote = clipped.truncated ? "\n... [output clipped by the output budget]" : "";
    return textResult(`${header}\n${clipped.text}${notice}${clipNote}`);
  },
});
