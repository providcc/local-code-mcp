import { buildTool, errorResult, textResult } from "../../Tool.js";
import { z } from "zod";
import fs from "node:fs";
import { atomicWriteFile, decodeEditableText, formatBytes, looksBinary } from "../../utils/file.js";
import { applyEdit, EditError } from "../shared/editUtils.js";
import { collectActiveEditDiagnostics } from "../shared/editDiagnostics.js";

const ChunkSchema = z.object({
  StartLine: z.number().int().min(1),
  EndLine: z.number().int().min(1),
  TargetContent: z.string(),
  ReplacementContent: z.string(),
  AllowMultiple: z.boolean().optional(),
});

type Chunk = z.infer<typeof ChunkSchema>;

export const MultiReplaceFileContentTool = buildTool({
  name: "multi_replace_file_content",
  title: "Multi-replace file content",
  description: `Makes several non-contiguous edits to the same file in one atomic call. Prefer this over
multiple replace_file_content calls when changing more than one separate block.
ReplacementChunks is a JSON array (or a JSON string encoding one) of chunks:
[{"StartLine":1,"EndLine":5,"TargetContent":"...","ReplacementContent":"...","AllowMultiple":false}]
All chunks are validated first; if any fails, the file is left untouched. Line numbers refer to
the original file. Each chunk uses the same matching rules as replace_file_content, including
tolerance for look-alike characters, trailing whitespace and CRLF/LF differences.
Args: TargetFile, ReplacementChunks.`,
  inputSchema: {
    TargetFile: z.string().min(1).describe("Absolute path of the file to edit. May contain environment variables."),
    ReplacementChunks: z
      .union([z.string(), z.array(ChunkSchema)])
      .describe(
        'A JSON array of chunks (or a string containing it). Each chunk: StartLine, EndLine, TargetContent, ReplacementContent, optional AllowMultiple.'
      ),
  },
  async call({ TargetFile, ReplacementChunks }, ctx) {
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

    let chunks: Chunk[];
    if (typeof ReplacementChunks === "string") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(ReplacementChunks);
      } catch (err) {
        return errorResult(
          `ReplacementChunks is not valid JSON: ${err instanceof Error ? err.message : String(err)}. Provide a JSON array of chunks.`
        );
      }
      const check = z.array(ChunkSchema).safeParse(parsed);
      if (!check.success) return errorResult(`Invalid ReplacementChunks: ${check.error.message}`);
      chunks = check.data;
    } else {
      chunks = ReplacementChunks;
    }

    if (chunks.length === 0) return errorResult("ReplacementChunks is empty; nothing to do.");
    const indexed = chunks.map((chunk, i) => ({ chunk, originalIndex: i + 1 }));
    for (const { chunk, originalIndex } of indexed) {
      if (chunk.EndLine < chunk.StartLine) {
        return errorResult(
          `No changes written. Chunk ${originalIndex}: EndLine (${chunk.EndLine}) must be >= StartLine (${chunk.StartLine}).`
        );
      }
    }
    const ordered = [...indexed].sort((a, b) => b.chunk.StartLine - a.chunk.StartLine);
    for (let i = 1; i < ordered.length; i++) {
      const upper = ordered[i - 1]!.chunk;
      const lower = ordered[i]!.chunk;
      if (lower.EndLine >= upper.StartLine) {
        return errorResult(
          `Overlapping chunks: lines ${lower.StartLine}-${lower.EndLine} and ${upper.StartLine}-${upper.EndLine}. Merge them into one chunk.`
        );
      }
    }

    let working = text;
    const summaries: string[] = [];
    for (const { chunk, originalIndex } of ordered) {
      try {
        const { text: next, result } = applyEdit(
          working,
          {
            startLine: chunk.StartLine,
            endLine: chunk.EndLine,
            targetContent: chunk.TargetContent,
            replacementContent: chunk.ReplacementContent,
            allowMultiple: chunk.AllowMultiple,
          },
          filePath
        );
        working = next;
        summaries.push(
          `chunk ${originalIndex}: lines ${result.rangeStartLine}-${result.rangeEndLine} -> ${result.newStartLine}-${result.newEndLine} (${result.occurrences} occurrence(s))`
        );
      } catch (err) {
        if (err instanceof EditError) {
          return errorResult(`No changes written. Chunk ${originalIndex} (StartLine ${chunk.StartLine}) failed: ${err.message}`);
        }
        throw err;
      }
    }

    atomicWriteFile(filePath, encode(working));
    const diagNote = await collectActiveEditDiagnostics([filePath], ctx);
    return textResult(`Edited ${filePath} atomically with ${ordered.length} chunk(s):\n${summaries.join("\n")}${diagNote}`);
  },
});
