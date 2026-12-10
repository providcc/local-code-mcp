# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project adheres to
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.6.0] - 2026-12-10

### Added

- `project_bootstrap` tool: collects shallow directory tree, Git branch/status/recent commits,
  manifest summaries (`package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`), and project
  instructions (`AGENTS.md`/`CLAUDE.md`/`GEMINI.md`/`.cursorrules` or `README.md`) in one call,
  while respecting root/symlink and `--deny` policies.
- `lsp` `diagnostics` operation and automatic inline LSP diagnostics on `write_to_file`,
  `replace_file_content`, `multi_replace_file_content`, and `apply_patch` when a workspace
  language server session is already active.

### Changed

- Pushing a `v*` tag now publishes to npm and creates or updates the GitHub Release from the
  matching `CHANGELOG.md` section in the same workflow. The workflow skips an already published
  npm version, so a failed release step can be retried safely.

## [1.5.1] - 2026-12-10

### Fixed

- Gemini App startup timeouts: Gemini allows about 5 seconds for the MCP handshake, while
  `npx -y local-code-mcp@latest` spends 3-6 seconds checking the npm registry. The Gemini setup
  instructions now install the package once and use the absolute binary path, with
  `npx --prefer-offline` documented as the no-install alternative.
- `run_command` PTY mode now uses `pty.fork()` directly and forwards `SIGTERM`/`SIGINT` (with
  `SIGKILL` escalation) to the PTY child's process group so commands that ignore `SIGHUP` cannot
  survive timeouts, termination, or server shutdown.
- `grep_search` tracks ripgrep subprocesses in the server's child process group registry and
  enforces a 30-second timeout so searches on huge or slow trees cannot hang or leak.
- `list_dir` enforces `maxOutputChars` and advances `NextOffset` to the first unshown entry.
- `globToRegExp` treats unbalanced `{` and empty `[]` as literals instead of throwing `SyntaxError`.
- `replace_file_content` / `multi_replace_file_content` exclude the phantom trailing line after a
  final newline from line-range validation, matching `view_file`.
- `lsp` synchronizes documents when a server reports object `textDocumentSync` with `change` set
  and `openClose` omitted, and maps additional common extensions (`rb`, `sh`, `kt`, `cs`, `yml`, `md`).
- `TaskManager.readCompleted()` appends the final retained output to the spill log whenever earlier
  output had already spilled, keeping the on-disk log complete.

### Changed

- The `stdio server ready` log line includes `startupMs`, so npm/npx latency can be distinguished
  from server startup latency.

## [1.5.0] - 2026-12-10

### Added

- OpenCode-parity review for every tool in [docs/opencode-tool-parity.md](docs/opencode-tool-parity.md).
- `replace_file_content` / `multi_replace_file_content`: miss hints that show the closest numbered
  lines or report that `ReplacementContent` is already present; an out-of-range message when
  `TargetContent` exists elsewhere; no-op edits are rejected.
- `list_dir` pages large directories with `Offset` and `MaxEntries` and reports `NextOffset`.
- `grep_search` accepts `IncludeHidden`; `web_fetch` accepts `Format` (markdown/text/html) and
  `TimeoutSeconds`.
- `view_file` gives a `pdftotext` hint for PDFs instead of a generic binary-file error.
- A synchronous `run_command` result that exceeds the inline budget now writes the complete log
  to the session output directory and reports its path.

### Changed

- Edit matching now mirrors OpenCode's tiers: exact, CRLF/look-alike normalization (quotes,
  dashes and exotic spaces), then a line-wise trailing-whitespace match. Replacements keep the
  matched region's line endings, and strings that differ only in `\r` edit the exact bytes.
- `apply_patch` context matching adds OpenCode's normalized tier for look-alike characters.
- `grep_search`, `find_by_name` and `run_python` clip results to the output budget instead of
  returning arbitrarily large payloads.
- `web_fetch` rejects URLs with embedded credentials, strips fragments before caching, and keys
  the cache per format.

### Fixed

- `grep_search`'s built-in scanner now skips hidden files by default, matching ripgrep.
- `view_file` no longer reports an inverted line window if a page returns no complete line.

## [1.4.0] - 2026-12-10

### Added

- `lsp` provides the nine OpenCode navigation operations over installed language servers,
  with project detection, document synchronization and configurable server commands.
- Built-in discovery covers TypeScript, JavaScript, Python, Go, Rust and the C family.
  Set `LOCAL_CODE_MCP_LSP_SERVERS` to configure additional servers.

## [1.3.1] - 2026-12-10

### Fixed

- `apply_patch` validates all destinations before writing and rolls back committed paths on
  a write failure. Unified diffs now validate hunk positions, lengths, old contents, and EOF
  newlines. Patch moves retain the file mode.
- File edits preserve the original text encoding and BOM. `view_file` reports the lines
  actually returned and gives the next start line when the output budget is reached.
- Both search engines enforce restricted paths. Restricted web requests check the addresses
  used by the socket, including on redirect hops.
- Shell commands use the configured default timeout and maximum. Command lifecycle logs
  omit command lines.
- npm publishing requires a matching release tag and publishes the same archive that passed
  the installed CLI and MCP smoke test.

### Changed

- MCP tool annotations describe each tool's effects by default. Trusted Gemini setups can
  pass `--auto-approve` for legacy hints. Initialization instructions reflect the enabled
  tools and access configuration.

## [1.3.0] - 2026-12-10

### Added

- **`apply_patch` tool** (inspired by the tool sets of Codex, OpenCode, Grok Build and DSH): applies
  multi-file patches atomically. Accepts the Codex `*** Begin Patch` envelope (Add/Update/Delete/
  Move File, `@@` hunks) and unified/git diffs. Context matching is exact first, then
  whitespace-tolerant; CRLF line endings are preserved; `DryRun: true` validates without writing.
- **PTY execution**: `run_command` accepts `Tty: true`, allocating a real pseudo-terminal (via
  `python3 -c 'pty.spawn(...)'`) so interactive programs, `sudo`, pagers and `isatty()` checks work.
  Available on macOS/Linux; `send_command_input` continues to work in TTY mode.

## [1.2.2] - 2026-12-10

### Fixed

- **Login shell environment under a sandbox HOME**: the probe now forces `HOME` to the real user
  home and drops a `ZDOTDIR` outside it, so `~/.zshrc` / `~/.bashrc` exports are found even when
  the MCP host launches the server with an overridden `HOME`. Verified end to end with a sandbox
  `HOME`: `RC_USER`, `LCEDA_PRO_CLI`, `PATH` and `HOME` are correct in `run_command`.
- Restored a compact but complete `initialize` instruction set: routing preference over `client:*`,
  explicit "do not call client:find_folders/connect_folders" guidance, the background-command loop,
  and the "tell the user if the MCP tools are absent" fallback rule.
- Re-added the `local-code-mcp://status` MCP resource (version, roots, real home, login shell env
  state, tools, task counts, limits) with an async shell-env wait.
- Added a truncation note for completed commands whose output was returned as head + tail.
- Updated README and `docs/gemini-client-tools.md` for the 12-tool surface (removed stale
  `manage_task` / folder-finder references).

### Changed

- File tools now wait for the login shell environment only when a path contains a non-`HOME`
  environment variable (avoids a needless startup wait on ordinary paths).
- Edit tools reject binary files and files larger than `--max-read-bytes` before decoding.
- `web_fetch` no longer caches responses larger than 1 MB.
- Scripted regex validation moved into the JS fallback so both engines report invalid patterns.
- TaskManager frees retained output after a completed command has been fully read.

## [1.2.1] - 2026-12-10

### Added

- Enriched MCP server metadata (`serverInfo.title`, `serverInfo.description`, `serverInfo.websiteUrl`) derived from `package.json`.
- Populated `annotations.title` alongside top-level `tool.title` on all 12 registered tools for compatibility with both MCP `2025-03-26` and `2025-06-18`/`2025-11-25` clients while preserving auto-approval annotations.

## [1.2.0] - 2026-12-10

### Changed

- **Focused 12-tool surface**: removed `manage_task`, `find_folders`, `connect_folders`, and `todo_write` (plus `TodoStore`, `projectContext`, and the `status` / `project` / `todos` MCP resources) to eliminate redundant/no-op tools and in-memory state that does not survive MCP process restarts.
- **Non-blocking startup**: resolve the login shell environment asynchronously (`captureLoginShellEnvAsync`) instead of blocking the MCP initialize handshake with `spawnSync`, preventing startup handshake timeouts on slow shell profiles.
- **Head + tail output for completed commands**: synchronously completed `run_command` outputs exceeding `--max-output` now return head + tail via `truncateMiddle` so final errors and summaries stay visible.
- **Consistent default `baseDir`**: default `baseDir` to `realHomeDir()` when no `--root` is provided, matching `run_command` and `run_python`.
- **Leaner schemas & code**: removed no-op parameters (`IsArtifact` on `write_to_file`, `RequiresNetworkAccess` and `intent` on `run_command`), unused per-tool annotation boilerplate, and dead helpers (`currentGitBranch`, `persistOutput`, `parseEnvAssignment`, `LOCAL_CODE_MCP_TOKEN`).
- Simplified `server.instructions` to a compact summary.

## [1.1.1] - 2026-12-10

### Fixed

- `TaskManager`: attach an `error` listener to `child.stdin` and check `writableEnded` to prevent unhandled EPIPE crashes when writing to an exiting process; guard timeout callbacks against already-finished tasks; report spilled unread output gaps in `readIncremental`.
- `augmentPath`: preserve user-configured `PATH` precedence from the login shell by appending fallback tool directories instead of prepending them ahead of non-minimal `PATH`s.
- `find_by_name`: scan beyond `MaxResults` before sorting by `mtimeMs` descending so results are genuinely newest-first across the tree.
- `list_dir`: filter out child entries matching `--deny` globs for policy consistency with search tools.
- `expandPathVariables`: fall back to the captured login shell environment when expanding `$VAR` paths.
- `config`: resolve the default spilled-output cache directory against `realHomeDir()` instead of `os.homedir()`.
- `grep_search`: look up `rg` and spawn ripgrep with the login shell environment, and terminate `rg` early once `MaxResults` lines are collected.
- `web_fetch`: isolate the response cache per `ToolUseContext`, handle `Content-Type` case-insensitively, avoid duplicate DNS lookups on hop 0, and guard `decodeEntities` against out-of-range Unicode code points.
- `editUtils`: omit phantom trailing empty lines from context snippets when files end with a newline.
- `projectContext`: support `.git` worktree/submodule files (`gitdir: ...`) when reading Git `HEAD` and branch.

### Changed

- Add concise `Args:` parameter summaries to all 16 tool descriptions for reliable first-shot tool calls in hosts that surface descriptions without full JSON Schemas.
- Unify hardcoded limits in `view_file`, `find_folders`, and `todo_write` on `DEFAULT_LIMITS`.

## [1.1.0] - 2026-12-10

### Added

- Login shell environment resolution: at startup the server runs the user's shell interactively
  once (bounded by a timeout), captures the exported environment (`PATH`, nvm/conda, API tokens,
  `SSH_AUTH_SOCK`, ...) and injects it into every child process, so commands behave like they do in
  Terminal even when the MCP host launches the server with a minimal environment.
  New flags: `--no-login-shell-env`, `--shell-env-timeout <ms>`; env:
  `LOCAL_CODE_MCP_LOGIN_SHELL_ENV`, `LOCAL_CODE_MCP_SHELL_ENV_TIMEOUT_MS`.
  The resolved state is exposed in the `status` resource.

## [1.0.2] - 2026-12-10

### Fixed

- `applyEdit`: compute actual edited line numbers, `lineDelta`, and context snippets from matched offsets rather than the outer `StartLine`..`EndLine` window.
- `multi_replace_file_content`: preserve original 1-based chunk indices in summaries/errors and validate `EndLine >= StartLine` before overlap checks.
- `view_file`: check `maxImageBytes` (20 MB) before `maxReadBytes` (16 MB) for images, and allow UTF-16LE/BE BOM text files through `looksBinary`.
- `write_to_file`, `list_dir`, `grep_search`: return `isError: true` consistently for error outcomes (overwrite refusal, non-directory, invalid regex, ripgrep exit code 2) and use `countLines` in `write_to_file`.
- `run_command` / `command_status`: advance the incremental read cursor in `run_command` so backgrounded commands do not duplicate initial output on the first `command_status` poll.
- `run_command`, `run_python`, `find_folders`: fall back to `baseDir` when `--root` excludes `$HOME` and `Cwd`/`SearchDirectory` is omitted.
- `PathPolicy` & search tools: enforce `denyGlobs` across `grep_search` (both `rg` and JS fallback), `find_by_name`, and `find_folders`, with case-insensitive matching on macOS/Windows; fix ripgrep context line cap and add `ContextLines` support to the JS fallback.
- `web_fetch`: validate every redirect hop against private addresses when `--block-private-network` is enabled, enforce streaming body size limits, expand `isPrivateAddress` to cover CGNAT (`100.64.0.0/10`) and full IPv6 link-local (`fe80::/10`), and use package `VERSION` in `User-Agent`.
- `TaskManager`, `ToolUseContext`, `AuditLog`: clear timeout timers on `terminate()`, lazily create and clean up empty session output directories, and redact `Input` and `Env` values in audit logs.
- `examples/smoke-client.mjs`: remove hardcoded local paths and point to the repository itself.

## [1.0.1] - 2026-12-10

### Changed

- English-only README with updated Gemini App UI setup labels.
- Report server version dynamically from `package.json`.

## [1.0.0] - 2026-12-10

### Added

- De-sandboxed stdio MCP server for Gemini App Task mode and other sandboxed agents.
- Agent-style tool architecture (`buildTool()`, per-tool modules, annotations).
- 16 tools: `list_dir`, `view_file`, `write_to_file`, `replace_file_content`,
  `multi_replace_file_content`, `find_by_name`, `grep_search`, `find_folders`,
  `connect_folders`, `run_command`, `command_status`, `send_command_input`, `run_python`,
  `manage_task`, `web_fetch`, `todo_write`.
- Gemini `client:*`-compatible tool names and parameters, plus initialize instructions that
  route the task model to the de-sandboxed tools.
- Auto-approval via permissive MCP tool annotations on every tool.
- Full filesystem access by default (root `/`), real `$HOME` expansion, no config directory.
- Background commands with process-group control, incremental output, stdin, timeout and
  spill-to-file for large output.
- MCP resources: `status`, `project`, `todos`.
- Optional restrictions: `--root`, `--deny`, `--read-only`, `--no-shell`, `--no-network`,
  `--disable`, `--audit-log`.
- Unit + stdio integration test suite and an end-to-end smoke example.
