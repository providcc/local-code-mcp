import { buildTool, errorResult, textResult, type ToolResult } from "../../Tool.js";
import { z } from "zod";
import fs from "node:fs";
import { DEFAULT_LIMITS } from "../../constants/version.js";
import { decodeText, detectImage, formatBytes, isBlockedDevicePath, looksBinary } from "../../utils/file.js";

const DEFAULT_LINES = DEFAULT_LIMITS.readLines;
const MAX_LINE_CHARS = DEFAULT_LIMITS.maxLineChars;

export const ViewFileTool = buildTool({
  name: "view_file",
  title: "View file",
  description: `Views a file from the local filesystem.
Text/code files are returned with line numbers ("<line>\u2192<content>", 1-indexed) so they can be
referenced in replace_file_content/multi_replace_file_content. Images (PNG/JPEG/GIF/WebP) are
attached as image content. Omit StartLine/EndLine for the whole file; large files are capped at
${DEFAULT_LINES} lines per call and can be read in windows. Args: AbsolutePath, StartLine?, EndLine?.`,
  inputSchema: {
    AbsolutePath: z
      .string()
      .min(1)
      .describe("The absolute path to the file to view. May contain environment variables such as $HOME."),
    StartLine: z.number().int().min(1).optional().describe("Optional. Starting line to view, 1-indexed, inclusive."),
    EndLine: z.number().int().min(1).optional().describe("Optional. Ending line to view, 1-indexed, inclusive."),
  },
  async call({ AbsolutePath, StartLine, EndLine }, ctx): Promise<ToolResult> {
    await ctx.ensureShellEnvForPath(AbsolutePath);
    const filePath = ctx.policy.resolve(AbsolutePath, { mustExist: true, tryMacScreenshot: true });
    if (isBlockedDevicePath(filePath)) return errorResult(`Refusing to read special device file: ${filePath}`);

    const stat = fs.statSync(filePath);
    if (stat.isDirectory()) return errorResult(`${filePath} is a directory. Use list_dir instead.`);
    if (!stat.isFile()) return errorResult(`${filePath} is not a regular file.`);
    const hardLimit = Math.max(ctx.config.maxReadBytes, ctx.config.maxImageBytes);
    if (stat.size > hardLimit) {
      return errorResult(
        `File is too large to view (${formatBytes(stat.size)} > limit ${formatBytes(hardLimit)}). Use grep_search or run_command (head/tail/sed) to inspect parts of it.`
      );
    }

    const buffer = fs.readFileSync(filePath);
    if (buffer.length === 0) return textResult(`${filePath} (empty file)`);

    const image = detectImage(buffer);
    if (image) {
      if (stat.size > ctx.config.maxImageBytes) {
        return errorResult(`Image is too large (${formatBytes(stat.size)} > ${formatBytes(ctx.config.maxImageBytes)}).`);
      }
      return {
        content: [
          { type: "text", text: `${filePath} (${image.mimeType}, ${formatBytes(stat.size)})` },
          { type: "image", data: buffer.toString("base64"), mimeType: image.mimeType },
        ],
      };
    }

    if (stat.size > ctx.config.maxReadBytes) {
      return errorResult(
        `File is too large to view (${formatBytes(stat.size)} > limit ${formatBytes(ctx.config.maxReadBytes)}). Use grep_search or run_command (head/tail/sed) to inspect parts of it.`
      );
    }

    if (buffer.subarray(0, 5).toString("ascii") === "%PDF-") {
      return errorResult(
        `${filePath} is a PDF (${formatBytes(stat.size)}). PDF rendering is not supported; extract text with run_command, e.g. 'pdftotext file.pdf -' (install poppler if needed).`
      );
    }

    if (looksBinary(buffer)) {
      return errorResult(`${filePath} appears to be a binary file (${formatBytes(stat.size)}). Use run_command with a decoder if you need its contents.`);
    }

    let text: string;
    try {
      text = decodeText(buffer);
    } catch (err) {
      return errorResult(`${filePath}: ${err instanceof Error ? err.message : String(err)}`);
    }

    const lines = text.split(/\r?\n/);
    if (lines.length > 1 && lines.at(-1) === "") lines.pop();
    const total = lines.length;
    const start = StartLine ?? 1;
    const requestedEnd = EndLine ?? total;
    if (start > total) return errorResult(`StartLine ${start} is beyond the end of ${filePath} (${total} lines).`);
    const end = Math.min(requestedEnd, total);
    if (end < start) return errorResult(`EndLine (${EndLine}) must be >= StartLine (${start}).`);

    const lineLimit = Math.min(end, start + DEFAULT_LINES - 1);
    const budget = ctx.config.maxOutputChars;
    const lineTruncation = "... [line truncated]";
    const out: string[] = [];
    let remaining = budget;
    for (let n = start; n <= lineLimit; n++) {
      const prefix = `${String(n).padStart(6)}\u2192`;
      const limit = Math.min(MAX_LINE_CHARS, budget - prefix.length - lineTruncation.length);
      const rawLine = lines[n - 1]!;
      const line = rawLine.length > limit ? `${rawLine.slice(0, limit)}${lineTruncation}` : rawLine;
      const cost = prefix.length + line.length + (out.length > 0 ? 1 : 0);
      if (cost > remaining) break;
      out.push(prefix + line);
      remaining -= cost;
    }

    const windowEnd = Math.max(start, start + out.length - 1);
    const notes: string[] = [];
    if (windowEnd < end) {
      notes.push(`... [showing lines ${start}-${windowEnd} of ${end} requested; NextStartLine=${windowEnd + 1}]`);
    }
    if (end < total) notes.push(`... [file has ${total} lines total; EndLine=${end} of ${total}]`);

    return textResult([`${filePath} (lines ${start}-${windowEnd} of ${total})`, ...out, ...notes].join("\n"));
  },
});
