import { buildTool, errorResult, textResult } from "../../Tool.js";
import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import { formatBytes } from "../../utils/file.js";

const DEFAULT_ENTRIES = 1000;
const MAX_ENTRIES = 10_000;

export const ListDirTool = buildTool({
  name: "list_dir",
  title: "List directory",
  description: `Lists the contents of a directory: files, subdirectories and symlinks with sizes.
The path may contain ~, $HOME or other environment variables; they are expanded. Entries are
sorted directories-first, then by name. Large directories are paged: pass Offset (1-based) and
MaxEntries; the footer gives the NextOffset when more entries remain.
Args: DirectoryPath, Offset?, MaxEntries?.`,
  inputSchema: {
    DirectoryPath: z
      .string()
      .min(1)
      .describe("The absolute path of the directory to list. May contain environment variables such as $HOME."),
    Offset: z.number().int().min(1).optional().describe("Entry to start from, 1-based. Default 1."),
    MaxEntries: z
      .number()
      .int()
      .min(1)
      .max(MAX_ENTRIES)
      .optional()
      .describe(`Maximum entries to return (default ${DEFAULT_ENTRIES}, max ${MAX_ENTRIES}).`),
  },
  async call({ DirectoryPath, Offset, MaxEntries }, ctx) {
    await ctx.ensureShellEnvForPath(DirectoryPath);
    const dir = ctx.policy.resolve(DirectoryPath, { mustExist: true });
    const stat = fs.statSync(dir);
    if (!stat.isDirectory()) {
      return errorResult(`Not a directory: ${dir}. Use view_file to read a file.`);
    }

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      throw new Error(`Cannot read directory ${dir}: ${err instanceof Error ? err.message : String(err)}`);
    }

    entries = entries.filter((entry) => !ctx.policy.isDeniedPath(path.join(dir, entry.name)));

    entries.sort((a, b) => {
      const aDir = a.isDirectory() ? 0 : 1;
      const bDir = b.isDirectory() ? 0 : 1;
      return aDir - bDir || a.name.localeCompare(b.name);
    });

    const total = entries.length;
    const offset = Offset ?? 1;
    if (total > 0 && offset > total) {
      return errorResult(`Offset ${offset} is beyond the end of ${dir} (${total} entries).`);
    }
    const limit = MaxEntries ?? DEFAULT_ENTRIES;
    const candidates = entries.slice(offset - 1, offset - 1 + limit);
    const budget = ctx.config.maxOutputChars;
    const lines: string[] = [];
    let usedChars = dir.length + 80;
    for (const entry of candidates) {
      const full = path.join(dir, entry.name);
      let kind = "FILE";
      let size = "";
      let link = "";
      try {
        if (entry.isSymbolicLink()) {
          kind = "LINK";
          link = ` -> ${fs.readlinkSync(full)}`;
        } else if (entry.isDirectory()) {
          kind = "DIR ";
        } else {
          size = formatBytes(fs.statSync(full).size);
        }
      } catch {
        kind = "????";
      }
      const line = `${kind} ${entry.name}${entry.isDirectory() ? "/" : ""}${link}${size ? `  ${size}` : ""}`;
      if (lines.length > 0 && usedChars + line.length + 1 > budget) break;
      lines.push(line);
      usedChars += line.length + 1;
    }

    const range = lines.length > 0 ? `, showing ${offset}-${offset + lines.length - 1}` : "";
    const header = `${dir} (${total} entr${total === 1 ? "y" : "ies"}${range})`;
    const nextOffset = offset + lines.length;
    const truncated =
      nextOffset <= total ? `\n... more entries available; NextOffset=${nextOffset}.` : "";
    return textResult([header, ...lines].join("\n") + truncated);
  },
});
