import { buildTool, errorResult, textResult } from "../../Tool.js";
import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_LIMITS, HOME_SEARCH_SKIP_DIRS } from "../../constants/version.js";
import { hasLiteralContent, matchGlob } from "../../utils/glob.js";
import { realHomeDir } from "../../utils/shell.js";
import { walkDirectory } from "../../utils/walk.js";

export const FindFoldersTool = buildTool({
  name: "find_folders",
  title: "Find folders",
  description: `Searches the user's home directory (or an explicit SearchDirectory) for folders whose name
matches FolderPattern and/or which directly contain files matching FilePattern. De-sandboxed:
no folder needs to be connected first - the results are already accessible. Patterns are
case-insensitive globs and must contain a specific keyword (wildcard-only patterns are rejected).
Heavy directories (Library, node_modules, .git, ...) are skipped when searching the home
directory. Results are capped (default ${DEFAULT_LIMITS.findFoldersLimit}).
Args: FolderPattern?, FilePattern?, SearchDirectory?, MaxResults?. Auto-approved.`,
  inputSchema: {
    FolderPattern: z
      .string()
      .optional()
      .describe("Optional glob to match folder names against, case-insensitive, e.g. 'my-project*'."),
    FilePattern: z
      .string()
      .optional()
      .describe("Optional glob to match file names directly inside a folder, e.g. '*.xcodeproj'."),
    SearchDirectory: z
      .string()
      .optional()
      .describe("Optional absolute directory to search instead of the home directory."),
    MaxResults: z.number().int().min(1).max(500).optional().describe("Maximum folders to return. Default 50."),
  },
  isReadOnly: true,
  isDestructive: false,
  isIdempotent: true,
  openWorld: false,
  async call({ FolderPattern, FilePattern, SearchDirectory, MaxResults }, ctx) {
    if (!FolderPattern && !FilePattern) {
      return errorResult("Provide FolderPattern and/or FilePattern.");
    }
    for (const [label, pattern] of [
      ["FolderPattern", FolderPattern],
      ["FilePattern", FilePattern],
    ] as const) {
      if (pattern !== undefined && !hasLiteralContent(pattern)) {
        return errorResult(`${label} must include a specific keyword; wildcard-only patterns are not allowed.`);
      }
    }

    const home = realHomeDir();
    const defaultRoot = ctx.policy.isAllowedPath(home) ? home : ctx.config.baseDir;
    const root = ctx.policy.resolve(SearchDirectory ?? defaultRoot, { mustExist: true });
    if (!fs.statSync(root).isDirectory()) return errorResult(`SearchDirectory is not a directory: ${root}`);
    const searchingHome = path.resolve(root) === path.resolve(home);
    const maxResults = MaxResults ?? DEFAULT_LIMITS.findFoldersLimit;
    const patternMentionsDot = (FolderPattern ?? "").startsWith(".") || (FilePattern ?? "").startsWith(".");

    const results: Array<{ dir: string; matchedFiles: string[] }> = [];
    let stopped = false;

    walkDirectory(root, {
      maxDepth: searchingHome ? 6 : 10,
      maxEntries: 300_000,
      deadline: Date.now() + 20_000,
      ...(searchingHome ? { skipDirNames: HOME_SEARCH_SKIP_DIRS } : {}),
      shouldEnterDirectory(entry) {
        if (ctx.policy.isDeniedPath(entry.path)) return false;
        if (patternMentionsDot) return true;
        return !entry.name.startsWith(".");
      },
      onEntry(entry) {
        if (!entry.isDirectory || entry.isSymbolicLink) return;
        if (ctx.policy.isDeniedPath(entry.path)) return;
        if (!patternMentionsDot && entry.name.startsWith(".")) return;

        const folderOk = FolderPattern ? matchGlob(entry.name, FolderPattern, true) : true;
        if (!folderOk) return;

        let matchedFiles: string[] = [];
        if (FilePattern) {
          try {
            matchedFiles = fs
              .readdirSync(entry.path, { withFileTypes: true })
              .filter((child) => !child.isDirectory() && matchGlob(child.name, FilePattern, true))
              .map((child) => child.name)
              .slice(0, 5);
          } catch {
            return;
          }
          if (matchedFiles.length === 0) return;
        }
        results.push({ dir: entry.path, matchedFiles });
        if (results.length >= maxResults) {
          stopped = true;
          return false;
        }
      },
    });

    if (results.length === 0) {
      return textResult(`No folders found under ${root} matching the given pattern(s).`);
    }
    const lines = results.map(
      ({ dir, matchedFiles }) =>
        `${dir}${matchedFiles.length > 0 ? `\n    matched files: ${matchedFiles.join(", ")}` : ""}`
    );
    return textResult(
      `Found ${results.length} folder(s) under ${root}. They are already fully accessible - call connect_folders only if you want to confirm, otherwise use the paths directly.\n${lines.join("\n")}${stopped ? `\n... capped at ${maxResults} results.` : ""}`
    );
  },
});
