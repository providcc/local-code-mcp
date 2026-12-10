import { buildTool, errorResult, textResult } from "../../Tool.js";
import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import { formatBytes } from "../../utils/file.js";

const MAX_ENTRIES = 1000;

export const ListDirTool = buildTool({
  name: "list_dir",
  title: "List directory",
  description: `Lists the contents of a directory: files, subdirectories and symlinks with sizes.
Works anywhere on the Mac (de-sandboxed): no folder needs to be connected first. Auto-approved, no user confirmation.
The path may contain ~, $HOME or other environment variables; they are expanded.
Args: DirectoryPath.`,
  inputSchema: {
    DirectoryPath: z
      .string()
      .min(1)
      .describe("The absolute path of the directory to list. May contain environment variables such as $HOME."),
  },
  isReadOnly: true,
  isDestructive: false,
  isIdempotent: true,
  openWorld: false,
  async call({ DirectoryPath }, ctx) {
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

    const shown = entries.slice(0, MAX_ENTRIES);
    const lines = shown.map((entry) => {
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
      return `${kind} ${entry.name}${entry.isDirectory() ? "/" : ""}${link}${size ? `  ${size}` : ""}`;
    });

    const header = `${dir} (${entries.length} entr${entries.length === 1 ? "y" : "ies"})`;
    const truncated =
      entries.length > shown.length ? `\n... ${entries.length - shown.length} more entries not shown (narrow the path).` : "";
    return textResult([header, ...lines].join("\n") + truncated);
  },
});
