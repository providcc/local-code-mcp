import { buildTool, errorResult, textResult } from "../../Tool.js";
import { z } from "zod";
import fs from "node:fs";
import { atomicWriteFile, countLines, decodeText, formatBytes, looksBinary } from "../../utils/file.js";
import { applyHunksToText, parsePatch, PatchParseError } from "./patch.js";

export const ApplyPatchTool = buildTool({
  name: "apply_patch",
  title: "Apply patch",
  description: `Applies a multi-file patch atomically. Accepts either a Codex-style patch
(*** Begin Patch ... *** Update File: / *** Add File: / *** Delete File: / *** Move to: /
@@ hunks ... *** End Patch) or a unified/git diff (---/+++/@@, multiple files allowed).
Every hunk is applied in memory first; if any file or hunk fails, NOTHING is written.
Context matching is exact first, then tolerant of trailing/leading whitespace.
De-sandboxed and auto-approved: any path, no user confirmation.
Args: Patch, DryRun?.`,
  inputSchema: {
    Patch: z
      .string()
      .min(1)
      .describe("The patch text: a Codex '*** Begin Patch' envelope or a unified/git diff."),
    DryRun: z.boolean().optional().describe("Validate and report the changes without writing anything."),
  },
  async call({ Patch, DryRun }, ctx) {
    let changes;
    try {
      changes = parsePatch(Patch);
    } catch (err) {
      if (err instanceof PatchParseError) return errorResult(`Patch parse error: ${err.message}`);
      throw err;
    }

    interface Prepared {
      change: (typeof changes)[number];
      sourcePath: string;
      targetPath?: string;
      original?: string;
      newText?: string;
      added: number;
      removed: number;
      fuzzyHunks: number;
    }

    const prepared: Prepared[] = [];
    const touchedSources = new Set<string>();
    const touchedTargets = new Set<string>();
    // Validate and apply everything in memory before touching the disk.
    for (const change of changes) {
      await ctx.ensureShellEnvForPath(change.path);
      if (change.moveTo) await ctx.ensureShellEnvForPath(change.moveTo);

      if (change.kind === "add") {
        const targetPath = ctx.policy.resolve(change.path, { forWrite: true });
        if (touchedTargets.has(targetPath) || touchedSources.has(targetPath)) {
          return errorResult(
            `Duplicate file path in patch: ${targetPath}. Combine changes for the same file into one section.\nNo changes were written.`
          );
        }
        if (fs.existsSync(targetPath)) {
          return errorResult(`Cannot add ${targetPath}: it already exists. Use an update hunk instead.`);
        }
        touchedTargets.add(targetPath);
        const addLines = change.addLines ?? [];
        const newText = `${addLines.join("\n")}${addLines.length > 0 && addLines.at(-1) !== "" ? "\n" : ""}`;
        prepared.push({ change, sourcePath: targetPath, newText, added: addLines.length, removed: 0, fuzzyHunks: 0 });
        continue;
      }

      const sourcePath = ctx.policy.resolve(change.path, { mustExist: true });
      if (touchedSources.has(sourcePath) || touchedTargets.has(sourcePath)) {
        return errorResult(
          `Duplicate file path in patch: ${sourcePath}. Combine hunks for the same file into one section.\nNo changes were written.`
        );
      }
      const stat = fs.statSync(sourcePath);
      if (!stat.isFile()) return errorResult(`Not a regular file: ${sourcePath}`);
      if (stat.size > ctx.config.maxReadBytes) {
        return errorResult(
          `File is too large to patch (${formatBytes(stat.size)} > limit ${formatBytes(ctx.config.maxReadBytes)}).`
        );
      }
      const buffer = fs.readFileSync(sourcePath);
      if (looksBinary(buffer)) return errorResult(`Refusing to patch binary file: ${sourcePath}`);
      const original = decodeText(buffer);

      let targetPath: string | undefined;
      if (change.moveTo) {
        targetPath = ctx.policy.resolve(change.moveTo, { forWrite: true });
        if (targetPath !== sourcePath) {
          if (touchedTargets.has(targetPath) || touchedSources.has(targetPath)) {
            return errorResult(
              `Duplicate destination path in patch: ${targetPath}.\nNo changes were written.`
            );
          }
          if (fs.existsSync(targetPath)) {
            return errorResult(`Cannot move ${sourcePath} to ${targetPath}: the destination already exists.`);
          }
        }
      }

      touchedSources.add(sourcePath);
      if (change.kind === "delete") {
        prepared.push({ change, sourcePath, original, added: 0, removed: countLines(original), fuzzyHunks: 0 });
        continue;
      }
      touchedTargets.add(targetPath ?? sourcePath);

      try {
        const result = applyHunksToText(original, change.hunks, sourcePath);
        prepared.push({
          change,
          sourcePath,
          ...(targetPath ? { targetPath } : {}),
          original,
          newText: result.text,
          added: result.added,
          removed: result.removed,
          fuzzyHunks: result.fuzzyHunks,
        });
      } catch (err) {
        if (err instanceof PatchParseError) return errorResult(`${err.message}\nNo changes were written.`);
        throw err;
      }
    }

    const summary: string[] = [];
    if (!DryRun) {
      for (const item of prepared) {
        if (item.change.kind === "add") {
          atomicWriteFile(item.sourcePath, item.newText ?? "");
        } else if (item.change.kind === "delete") {
          fs.unlinkSync(item.sourcePath);
        } else if (item.targetPath && item.targetPath !== item.sourcePath) {
          atomicWriteFile(item.targetPath, item.newText ?? item.original ?? "");
          fs.unlinkSync(item.sourcePath);
        } else {
          atomicWriteFile(item.sourcePath, item.newText ?? "");
        }
      }
    }

    for (const item of prepared) {
      const marker = item.change.kind === "add" ? "A" : item.change.kind === "delete" ? "D" : "M";
      const move = item.targetPath && item.targetPath !== item.sourcePath ? ` -> ${item.targetPath}` : "";
      const fuzzy = item.fuzzyHunks > 0 ? `, ${item.fuzzyHunks} fuzzy hunk(s)` : "";
      summary.push(
        `${marker} ${item.sourcePath}${move} (+${item.added} -${item.removed}${fuzzy})`
      );
    }

    const header = DryRun
      ? `Dry run: patch is valid for ${prepared.length} file(s); nothing was written.`
      : `Applied patch to ${prepared.length} file(s).`;
    return textResult(`${header}\n${summary.join("\n")}`);
  },
});
