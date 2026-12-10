# OpenCode tool parity review

Date: 2026-12-10

Reference implementation: [`anomalyco/opencode`](https://github.com/anomalyco/opencode) `dev`
(the installed CLI is v2.3.2), mainly `packages/core/src/tool/*` and
`packages/core/src/tool/plugin/*`.

Goal: compare every `local-code-mcp` tool with its OpenCode counterpart and adopt the
improvements that fit an MCP server addressed by Gemini Task mode and other hosts. MCP has no
interactive permission prompt, no push notification for background work, and a text/image tool
result shape, so parity is about behavior and recovery hints, not about copying the framework.

## Summary

| local-code-mcp | OpenCode counterpart | Outcome |
| --- | --- | --- |
| `list_dir` | `read` (directory branch) | Adopted paging (`Offset`, `MaxEntries`) and `NextOffset`. |
| `view_file` | `read` | Kept line-numbered windows; added a PDF extraction hint and hardened the window footer. |
| `write_to_file` | `write` | Kept the safer no-clobber default (`Overwrite=false`); no other change. |
| `replace_file_content` | `edit` | Adopted look-alike normalization, trailing-whitespace fallback, miss hints, no-op rejection, exact line-ending edits and per-region EOL handling. |
| `multi_replace_file_content` | `edit` + `patch` | Inherits the improved matcher; keeps the all-or-nothing chunk semantics. |
| `apply_patch` | `patch` | Added the normalized context tier used by OpenCode's patch matcher. Kept atomic duplicate-path rejection and `DryRun`. |
| `find_by_name` | `glob` | Kept the richer metadata (type, size, mtime), the walker and hidden-file default; added an output budget. |
| `grep_search` | `grep` | Added `IncludeHidden`, aligned the built-in scanner with ripgrep's hidden-file default, and bounded output. |
| `lsp` | no model-facing LSP tool | Already implements the same nine navigation operations; no change. |
| `run_command` | `shell` | Kept polling via `command_status` (MCP has no completion push); adopted full-output logs for truncated synchronous results. |
| `command_status` | `shell` (`wait`) | No change. |
| `send_command_input` | `shell` (stdin/stop) | No change. |
| `run_python` | no direct counterpart (Code Mode `Bun`) | Added head + tail truncation within the model output budget. |
| `web_fetch` | `webfetch` | Adopted `Format`, `TimeoutSeconds`, credential rejection, fragment-insensitive cache keys and per-format caching. |

## Read family

OpenCode's `read` handles text, images, PDFs, audio/video, directories, 2,000-line/50 KiB
pages, oversized lines, and missing-path suggestions discovered by re-rooting and edit distance.

`view_file` already has the important model-facing behavior: 1-based `N→line` prefixes, byte
and line windows, image attachments, a next-line footer and path suggestions from `PathPolicy`.
We did not add PDF/audio/video attachments because MCP clients differ in embedded-resource
support; a PDF now gets an explicit `pdftotext` hint instead of "binary file". We also fixed the
footer when the output budget returns no complete line.

`list_dir` now pages like `read` does: `Offset`/`MaxEntries`, an explicit `showing X-Y` range,
and `NextOffset` when more entries remain, instead of silently cutting at 1,000 entries.

## Edit family

OpenCode's `edit` is the strongest reference in this repository:

1. match exact text;
2. retry after normalizing typographic quotes, dashes and exotic spaces;
3. retry line-by-line ignoring trailing whitespace;
4. reject a no-op edit;
5. detect an edit that changes only line endings and apply it to the exact bytes;
6. preserve the line endings of the matched region;
7. on a miss, say when `newString` is already present and show the closest numbered lines.

`replace_file_content` and `multi_replace_file_content` now implement all of these while keeping
their line-range restriction, which is the extra safety property this project had. The error path
also reports when `TargetContent` exists outside the selected range, so the model can widen the
range instead of rereading the file.

## Patch

OpenCode matches patch context in four tiers: exact, right-trimmed, trimmed, and normalized.
`apply_patch` had the first three; it now has the normalized tier as well, so copy/paste quote and
dash variants no longer fail a Codex hunk.

Deliberately kept differences:

- a patch may not touch the same path twice (OpenCode applies sequential updates in memory);
  rejecting duplicates keeps the operation atomic and unambiguous;
- `DryRun` remains available for validation without writes;
- destination paths are validated and committed with rollback, including file modes.

## Search

OpenCode `grep`/`glob` use ripgrep, default to hiding dotfiles, cap results and render file-grouped
output with a truncation notice. `local-code-mcp` keeps its grep-style `path:line:text` output for
compatibility with Gemini client tools, but now:

- accepts `IncludeHidden`; when false, the built-in JS scanner skips dotfiles just like ripgrep
  (previously the two engines disagreed);
- clips results to `--max-output` on a line boundary, so a 5,000-line result cannot fill the
  model context;
- keeps `ContextLines`, include/exclude globs and the ripgrep → JS fallback.

`find_by_name` keeps newest-first metadata and now clips its result list to the same budget. It
also keeps this project's walker semantics: VCS metadata directories are skipped, hidden files are
included, and `.gitignore` is not applied (OpenCode's `glob` delegates both behaviors to ripgrep).
Changing that default would silently hide files that users already search by name, so it is left
as a documented difference.

## Shell and Python

OpenCode's `shell` runs one tool with `background`, moves timed-out foreground commands to the
background, streams output to a file, and relies on session notifications. This project's
Gemini-compatible surface intentionally uses `run_command` + `command_status` + `send_command_input`
because MCP has no reliable completion push; polling with a long wait is the documented pattern.

`TimeoutMs` also remains a hard timeout that kills the process group, rather than OpenCode's
"move a timed-out foreground command to the background" behavior: without completion push, a
silently backgrounded timeout would leave the model waiting on a command it believes failed. The
documented pattern is to set `WaitMsBeforeAsync` low for servers and poll with `command_status`.

One OpenCode property was missing: a readable copy of output that exceeds the inline budget.
`TaskManager.readCompleted` used to discard the omitted middle after returning head + tail. It now
writes the complete output to the session log and reports the path, like OpenCode's
`fullOutputPath`.

`run_python` now returns stdout/stderr as head + tail within the output budget instead of allowing
several hundred kilobytes of stream capture to reach the model.

## Web fetch

OpenCode's `webfetch` adds `format` (markdown/text/html), `timeout`, URL credential rejection,
fragment stripping, per-format request headers and cached responses. `web_fetch` now does the same:

- `Format` defaults to `markdown`, so existing calls are unchanged;
- `TimeoutSeconds` defaults to 30 s and is capped at 120 s;
- URLs with embedded credentials are rejected before any request;
- fragments are removed, so `#section` URLs share one cache entry;
- cache keys include the format;
- `Format=html` returns raw HTML and `Format=text` returns plain text; non-HTML content is
  returned as-is in every format.

## LSP

There is no model-facing LSP tool in OpenCode v2. This project's `lsp` already exposes the same
nine operations used by the OpenCode editor integration (`goToDefinition`, `findReferences`,
`hover`, `documentSymbol`, `workspaceSymbol`, `goToImplementation`, `prepareCallHierarchy`,
`incomingCalls`, `outgoingCalls`) with document synchronization, path-policy filtering and server
restart. No behavior change was needed.

## Deliberate differences

- **Permissions:** MCP exposes hints (`readOnlyHint`, `destructiveHint`, ...), not an approval
  flow. This project keeps `--read-only`, `--deny`, `--disable` and per-tool annotations instead
  of an OpenCode-style permission service.
- **Background work:** no session bus or synthetic notifications; polling is the contract.
- **Media:** images are attached; PDFs/audio/video are not, because embedded MCP resources are not
  uniformly rendered.
- **Write safety:** `write_to_file` refuses to overwrite by default, and edit tools require a line
  range when one is supplied.
- **Code Mode:** OpenCode's `execute`/Code Mode and its Effect-based tool registry are outside the
  scope of a de-sandboxed MCP server aimed at Gemini Task mode.

## Verification

`npm test` covers the new behavior: look-alike/whitespace matching, miss hints, line-ending-only
edits, mixed-EOL regions, normalized patch context, hidden-file grep, directory paging,
`web_fetch` formats/credentials/fragment caching, and the synchronous output spill file.
