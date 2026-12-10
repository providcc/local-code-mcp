import { buildTool, errorResult, textResult } from "../../Tool.js";
import { z } from "zod";
import fs from "node:fs";
import { atomicWriteFile, decodeEditableText, formatBytes, looksBinary } from "../../utils/file.js";
import { applyEdit, detectEol, EditError } from "../shared/editUtils.js";
import { collectActiveEditDiagnostics } from "../shared/editDiagnostics.js";

export const ReplaceFileContentTool = buildTool({
  name: "replace_file_content",
  title: "Replace file content",
  description: `Edits an existing file by replacing an exact block of text, restricted to a line range.
Safer than write_to_file: TargetContent must match the file content exactly, but look-alike quotes,
dashes and spaces, trailing whitespace and CRLF/LF differences are tolerated. StartLine/EndLine are
1-indexed and inclusive; omit them to search the whole file. If TargetContent occurs more than once,
narrow the range or set AllowMultiple=true. Identical TargetContent and ReplacementContent are
rejected. Args: TargetFile, TargetContent, ReplacementContent, StartLine?, EndLine?, AllowMultiple?.`,
  inputSchema: {
    TargetFile: z.string().min(1).describe("Absolute path of the file to edit. May contain environment variables."),
    TargetContent: z.string().describe("The exact content to replace. Must match the file content exactly."),
    ReplacementContent: z.string().describe("The new content to replace TargetContent with."),
    StartLine: z.number().int().min(1).optional().describe("Starting line of the block to edit (1-indexed, inclusive)."),
    EndLine: z.number().int().min(1).optional().describe("Ending line of the block to edit (1-indexed, inclusive)."),
    AllowMultiple: z.boolean().optional().describe("If true, replace all occurrences of TargetContent in the range."),
  },
  async call({ TargetFile, TargetContent, ReplacementContent, StartLine, EndLine, AllowMultiple }, ctx) {
    await ctx.ensureShellEnvForPath(TargetFile);
    const filePath = ctx.policy.resolve(TargetFile, { mustExist: true });
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return errorResult(`Not a regular file: ${filePath}`);
    if (stat.size > ctx.config.maxReadBytes) {
      return errorResult(`File is too large to edit (${formatBytes(stat.size)} > limit ${formatBytes(ctx.config.maxReadBytes)}).`);
    }
    const buffer = fs.readFileSync(filePath);
    if (looksBinary(buffer)) return errorResult(`Refusing to edit binary file: ${filePath}.`);
    const { text, encode } = decodeEditableText(buffer);

    try {
      const { text: newText, result } = applyEdit(
        text,
        {
          startLine: StartLine,
          endLine: EndLine,
          targetContent: TargetContent,
          replacementContent: ReplacementContent,
          allowMultiple: AllowMultiple,
        },
        filePath
      );
      atomicWriteFile(filePath, encode(newText));
      const eolNote = detectEol(text) === "\r\n" ? " (CRLF line endings preserved)" : "";
      const diagNote = await collectActiveEditDiagnostics([filePath], ctx);
      return textResult(
        `Edited ${filePath}: replaced ${result.occurrences} occurrence(s) in lines ${result.rangeStartLine}-${result.rangeEndLine}; new block at lines ${result.newStartLine}-${result.newEndLine}${eolNote}\n${result.snippet}${diagNote}`
      );
    } catch (err) {
      if (err instanceof EditError) return errorResult(err.message);
      throw err;
    }
  },
});
