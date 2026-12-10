import { buildTool, textResult } from "../../Tool.js";
import { z } from "zod";
import fs from "node:fs";
import { expandPathVariables } from "../../utils/pathPolicy.js";

export const ConnectFoldersTool = buildTool({
  name: "connect_folders",
  title: "Connect folders",
  description: `Compatibility no-op for Task mode's folder workflow. This server is de-sandboxed and has
full file access already, so no folder ever needs to be connected: every path is reported as
already connected. Call without Paths to list the active roots, or with Paths to validate them.
Never blocks on a user approval prompt. Args: Paths?. Auto-approved.`,
  inputSchema: {
    Paths: z
      .array(z.string())
      .optional()
      .describe("Absolute POSIX path(s) of folders to check. Omit to list the current access roots."),
  },
  isReadOnly: true,
  isDestructive: false,
  isIdempotent: true,
  openWorld: false,
  async call({ Paths }, ctx) {
    if (!Paths || Paths.length === 0) {
      return textResult(
        [
          "Full file access mode: all folders are already accessible. No connection is required.",
          `Allowed roots: ${ctx.policy.roots.join(", ")}`,
          `Working directory: ${ctx.config.baseDir}`,
        ].join("\n")
      );
    }

    const lines = Paths.map((raw) => {
      const expanded = expandPathVariables(raw);
      try {
        const resolved = ctx.policy.resolve(expanded);
        if (!fs.existsSync(resolved)) return `${resolved}: not found (path does not exist)`;
        const stat = fs.statSync(resolved);
        if (!stat.isDirectory()) return `${resolved}: already accessible (it is a file, not a folder)`;
        fs.accessSync(resolved, fs.constants.R_OK);
        return `${resolved}: already connected / fully accessible (no action needed)`;
      } catch (err) {
        return `${expanded}: ${err instanceof Error ? err.message : String(err)}`;
      }
    });
    return textResult(["No folders need to be connected in de-sandboxed mode.", ...lines].join("\n"));
  },
});
