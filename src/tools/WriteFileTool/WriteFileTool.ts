import { buildTool, errorResult, textResult } from "../../Tool.js";
import { z } from "zod";
import fs from "node:fs";
import { atomicWriteFile, countLines, formatBytes } from "../../utils/file.js";
import { collectActiveEditDiagnostics } from "../shared/editDiagnostics.js";

export const WriteFileTool = buildTool({
  name: "write_to_file",
  title: "Write file",
  description: `Creates a new file or overwrites an existing one with text content. Parent directories are
created automatically.
By default (Overwrite=false) an existing file is an error - pass Overwrite=true to replace it, or use
replace_file_content for a targeted edit. Args: TargetFile, Content, Overwrite?.`,
  inputSchema: {
    TargetFile: z
      .string()
      .min(1)
      .describe("The absolute path to create or overwrite. May contain environment variables such as $HOME."),
    Content: z.string().describe("The text content to write to the file."),
    Overwrite: z
      .boolean()
      .optional()
      .describe("Set to true to overwrite an existing file. Default false: error if the file already exists."),
  },
  async call({ TargetFile, Content, Overwrite }, ctx) {
    await ctx.ensureShellEnvForPath(TargetFile);
    const filePath = ctx.policy.resolve(TargetFile, { forWrite: true });
    const exists = fs.existsSync(filePath);
    if (exists && !Overwrite) {
      return errorResult(
        `Refusing to overwrite existing file ${filePath}. Pass Overwrite=true to replace it, or use replace_file_content for a targeted edit.`
      );
    }
    if (exists && !fs.statSync(filePath).isFile()) {
      return errorResult(`Not a regular file: ${filePath}.`);
    }
    atomicWriteFile(filePath, Content);
    const bytes = Buffer.byteLength(Content, "utf8");
    const action = exists ? "overwrote" : "created";
    const diagNote = await collectActiveEditDiagnostics([filePath], ctx);
    return textResult(`${action} ${filePath} (${formatBytes(bytes)}, ${countLines(Content)} lines)${diagNote}`);
  },
});
