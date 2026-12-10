import { buildTool, errorResult, textResult } from "../../Tool.js";
import { z } from "zod";
import fs from "node:fs";
import { countLines, decodeEditableText, formatBytes, looksBinary } from "../../utils/file.js";
import { commitChanges, planDirectories, type FileChange } from "./commit.js";
import { applyHunksToText, parsePatch, PatchParseError } from "./patch.js";
import { collectActiveEditDiagnostics } from "../shared/editDiagnostics.js";

export const ApplyPatchTool = buildTool({
  name: "apply_patch",
  title: "Apply patch",
  description: `Applies a multi-file Codex patch or a unified/git text diff.
Validates every file before writing and rolls back earlier file changes on a commit error.
Unified diffs require exact line positions and context. Codex hunks try exact context first,
then tolerate edge whitespace and look-alike quotes, dashes and spaces. Args: Patch, DryRun?.`,
  inputSchema: {
    Patch: z.string().min(1).describe("The patch text: a Codex '*** Begin Patch' envelope or a unified/git diff."),
    DryRun: z.boolean().optional().describe("Validate and report the changes without writing anything."),
  },
  async call({ Patch, DryRun }, ctx) {
    try {
      const changes = parsePatch(Patch);
      await Promise.all(changes.flatMap(({ path, moveTo }) =>
        [ctx.ensureShellEnvForPath(path), ctx.ensureShellEnvForPath(moveTo)]
      ));

      const files: FileChange[] = [];
      const summary: string[] = [];
      const touched = new Set<string>();
      const reserve = (file: string): void => {
        if (touched.has(file)) throw new PatchParseError(`Duplicate file path in patch: ${file}.`);
        touched.add(file);
      };

      for (const change of changes) {
        if (change.kind === "add") {
          const target = ctx.policy.resolve(change.path, { forWrite: true });
          reserve(target);
          let newText: string;
          const addLines = change.addLines ?? [];
          if (change.unified) {
            newText = applyHunksToText("", change.hunks, target).text;
          } else {
            newText = addLines.length ? `${addLines.join("\n")}\n` : "";
          }
          files.push({ path: target, after: Buffer.from(newText), mode: change.addMode });
          summary.push(`A ${target} (+${addLines.length} -0)`);
          continue;
        }

        const source = ctx.policy.resolve(change.path, { mustExist: true });
        reserve(source);
        const before = fs.lstatSync(source);
        if (!before.isFile()) throw new PatchParseError(`Not a regular file: ${source}`);
        if (before.size > ctx.config.maxReadBytes) {
          throw new PatchParseError(
            `File is too large to patch (${formatBytes(before.size)} > limit ${formatBytes(ctx.config.maxReadBytes)}).`
          );
        }
        const bytes = fs.readFileSync(source);
        if (looksBinary(bytes)) throw new PatchParseError(`Refusing to patch binary file: ${source}`);
        const { text, encode } = decodeEditableText(bytes);
        const result = applyHunksToText(text, change.hunks, source);
        if (change.kind === "delete") {
          if (change.unified && (result.text !== "" || (change.hunks.length === 0 && bytes.length !== 0))) {
            throw new PatchParseError(`Deletion hunk does not cover the entire file: ${source}.`);
          }
          files.push({ path: source, before });
          summary.push(`D ${source} (+0 -${countLines(text)})`);
          continue;
        }

        const target = change.moveTo ? ctx.policy.resolve(change.moveTo, { forWrite: true }) : source;
        const after = result.text === text ? bytes : encode(result.text);
        if (target !== source) {
          reserve(target);
          files.push({ path: target, after, mode: before.mode & 0o777 }, { path: source, before });
        } else {
          files.push({ path: source, before, after });
        }

        const move = target !== source ? ` -> ${target}` : "";
        const fuzzy = result.fuzzyHunks > 0 ? `, ${result.fuzzyHunks} fuzzy hunk(s)` : "";
        summary.push(`M ${source}${move} (+${result.added} -${result.removed}${fuzzy})`);
      }

      const directories = planDirectories(files);
      if (!DryRun) commitChanges(files, directories);
      const header = DryRun
        ? `Dry run: patch is valid for ${changes.length} file(s); nothing was written.`
        : `Applied patch to ${changes.length} file(s).`;
      const writtenFiles = DryRun ? [] : files.filter((f) => f.after !== undefined).map((f) => f.path);
      const diagNote = writtenFiles.length > 0 ? await collectActiveEditDiagnostics(writtenFiles, ctx) : "";
      return textResult([header, ...summary].join("\n") + diagNote);
    } catch (err) {
      if (err instanceof PatchParseError) return errorResult(`Patch validation failed: ${err.message}\nNo changes were written.`);
      throw err;
    }
  },
});
