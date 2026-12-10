# local-code-mcp

[![CI](https://github.com/providcc/local-code-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/providcc/local-code-mcp/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/local-code-mcp.svg)](https://www.npmjs.com/package/local-code-mcp)
[![npm downloads](https://img.shields.io/npm/dm/local-code-mcp.svg)](https://www.npmjs.com/package/local-code-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](package.json)
[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-lightgrey.svg)](#compatibility)

**A de-sandboxed local coding MCP server for Gemini App Task mode, MUSE and any MCP client.**
It runs natively on your Mac, exposes file editing, shell, background tasks, Python and web fetch,
and lets an agent work with **full local access** instead of a sandbox.

[![Install with npx](https://img.shields.io/badge/install-npx%20-y%20local--code--mcp%40latest-2ea44f)](#install)
[![Gemini App](https://img.shields.io/badge/Gemini%20App-Task%20mode-4285F4)](#gemini-app-task-mode)

---

## What is local-code-mcp?

`local-code-mcp` is a [Model Context Protocol](https://modelcontextprotocol.io) (MCP) server that
turns a sandboxed desktop agent into a full local coding agent.

Gemini App's Task mode ships with built-in tools named `client:*` (`client:run_command`,
`client:view_file`, `client:write_to_file`, `client:replace_file_content`, ...). They are useful,
but they are confined to a synthetic workspace, a sandbox `$HOME`, and folders the user connected
one by one. `local-code-mcp` implements the same primitives as a separate local MCP server with
**none of those restrictions**: the whole filesystem, the real `$HOME`, the network, process
control and your normal developer toolchain.

It is a single Node.js process speaking MCP over stdio - no account, no API key, no config
directory, no password, no telemetry. It uses `@modelcontextprotocol/sdk`, `zod`, `undici`
for restricted HTTP requests, and `vscode-languageserver-protocol` for editor navigation.

> **Security warning**: this is a YOLO-mode tool by design. Any MCP client connected to it can
> read, write and execute anything your user account can. Only connect it to agents you trust and
> read [SECURITY.md](SECURITY.md) before enabling it.

---

## Install

```bash
# install once (recommended, fastest startup)
npm install -g local-code-mcp@latest

# or run without installing
npx --prefer-offline -y local-code-mcp@latest
```

Requires Node.js >= 20.

### Gemini App (Task mode)

Gemini allows about **5 seconds** for an MCP server to complete its startup handshake.
`npx ...@latest` asks the npm registry for the newest version on every launch; that check alone
can take 3-6 seconds and make Gemini report a startup timeout. Install the package once and point
Gemini at the binary instead:

```bash
npm install -g local-code-mcp@latest
which local-code-mcp      # e.g. /opt/homebrew/bin/local-code-mcp
```

Open **Connect to MCP server → Local MCP** and fill in:

| Field | Value |
| --- | --- |
| **Name** | `local-code-mcp` |
| **Description** | `De-sandboxed coding tools: full file access, shell, background tasks, Python, web fetch` |
| **Command** | `/opt/homebrew/bin/local-code-mcp --auto-approve` (use your `which` path) |
| **Allow full file access** | ✅ checked |

Then use it in **Task mode**, or mention it with `@` in a chat. The optional `--auto-approve`
flag preserves the legacy permissive approval hints for trusted setups. If you prefer not to
install globally, `npx --prefer-offline -y local-code-mcp@latest --auto-approve` skips the
registry check after the first download. Update an existing global install with
`npm install -g local-code-mcp@latest` and restart the app.

### Other MCP clients (MUSE, Antigravity-style agents, desktop hosts, SDKs)

Generic stdio configuration:

```json
{
  "mcpServers": {
    "local-code-mcp": {
      "command": "npx",
      "args": ["-y", "local-code-mcp@latest"]
    }
  }
}
```

If your client sandboxes MCP processes, grant this server full file access in the client.
Otherwise the server inherits the sandbox and operations outside the allowed roots fail with
`EPERM` / "Operation not permitted".

---

## Features

- **Full local file access** - read, write and edit anywhere on disk by default (root `/`).
- **Real `$HOME`** - `~` and `$HOME` expand to the real user home even if the client overrides
  `$HOME`; child processes inherit it too.
- **Login shell environment** - on startup the server resolves your terminal environment once
  (`~/.zshrc` / `~/.bashrc` exports: PATH, nvm/conda, API tokens, `SSH_AUTH_SOCK`, ...) and injects
  it into every command it runs. GUI-launched MCP servers normally get a minimal environment, which
  is why tools "work in Terminal" but not from an agent. Disable with `--no-login-shell-env`.
- **Tool annotations** - the default hints describe each tool's effects. Trusted clients can
  opt into legacy permissive hints with `--auto-approve`.
- **Gemini-compatible tool names** - `list_dir`, `view_file`, `write_to_file`,
  `replace_file_content`, `command_status`, `send_command_input`, `run_command`, ... mirror the
  first-party schemas (including PascalCase parameter names) for the exposed subset.
- **Background command control** - `command_id`s, incremental output, stdin, termination,
  process-group kill, timeouts and output spill files.
- **Search that scales** - ripgrep-backed content search with a built-in fallback and a
  newest-first glob finder.
- **Language-aware navigation** - find definitions, references, symbols, implementations,
  hover information and call hierarchy through installed language servers.
- **Safe editing** - exact block replacement within line ranges, atomic single-file writes,
  encoding and BOM preservation, and preflight validation and rollback for multi-file patches.
- **Interactive commands** - `Tty: true` on `run_command` allocates a real pseudo-terminal so
  REPLs, `sudo`, pagers and programs that check `isatty()` behave like in Terminal.
- **No config directory** - flags and environment variables only; defaults are fully open.
- **Zero auth** - stdio transport only; nothing listens on a socket.

---

## Use cases and scenarios

| Scenario | How local-code-mcp helps |
| --- | --- |
| **Edit a repo outside Gemini's connected folders** | Any absolute path is readable and writable; no folder approval round-trip. |
| **Run builds, tests and linters** | `run_command` executes `npm test`, `pytest`, `cargo build`, `make` with your full toolchain and network. |
| **Drive dev servers and REPLs** | Background commands expose `command_id`, `command_status` and `send_command_input` for interactive stdin. |
| **Inspect logs and system files** | Read `/var/log`, dotfiles, or a crashed process's output without sandbox restrictions. |
| **Automate macOS developer tools** | Use `osascript`, `open`, `xcrun`, Homebrew binaries - the sandbox normally blocks `.app` executables and the pasteboard. |
| **Fetch docs and local dev servers** | `web_fetch` handles HTML→Markdown, caches responses for 15 minutes, and allows localhost/private addresses by default. |
| **Use MUSE / other sandboxed agents** | Standard MCP over stdio; no Gemini-specific dependency in the protocol layer. |

---

## Tools

| Tool | What it does |
| --- | --- |
| `project_bootstrap` | Collect repo context in one call: shallow tree, Git branch/status/recent commits, manifest summaries (`package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`) and `AGENTS.md`/`CLAUDE.md`/`GEMINI.md`/`README.md`. |
| `list_dir` | List a directory (files, dirs, symlinks, sizes), with `Offset`/`MaxEntries` paging. |
| `view_file` | Read a text file with line numbers, or attach an image (PNG/JPEG/GIF/WebP). `StartLine`/`EndLine` windows; PDFs get a text-extraction hint. |
| `write_to_file` | Create a file (parents auto-created) or overwrite with `Overwrite: true`; appends inline LSP diagnostics when a server session is active. |
| `replace_file_content` | Exact block replacement constrained to a line range; tolerates CRLF/LF, look-alike quotes/dashes/spaces and trailing whitespace, suggests nearby lines on a miss, and appends inline LSP diagnostics when active. |
| `multi_replace_file_content` | Several non-contiguous edits in one atomic write; all chunks validated first, with inline LSP diagnostics when active. |
| `apply_patch` | Multi-file Codex or unified/git text patch with validation, optional dry run, fuzzy context, rollback after a commit error, and inline LSP diagnostics when active. |
| `find_by_name` | Glob search for files/directories (newest first), with depth, type and result limits. |
| `grep_search` | Content search (ripgrep-backed), literal or regex, include/exclude globs, optional hidden files and a bounded output. |
| `lsp` | Query a project's language server for editor navigation, symbol information and file diagnostics. |
| `run_command` | Native shell command with backgrounding, `command_id`, timeout, env, stdin and optional PTY (`Tty`); overflowing output is kept in a full log. |
| `command_status` | Wait (up to 45 s) and read **new** output of a background command. |
| `send_command_input` | Write stdin to a running command or terminate its process group. |
| `run_python` | Stateless Python 3 snippet returning stdout/stderr/exit code, truncated head + tail within the output budget. |
| `web_fetch` | Fetch http(s) URLs (including localhost) as Markdown, text or HTML, with a per-format 15-minute cache and timeout. |

### Mapping from Gemini task-mode tools

| Gemini `client:*` | local-code-mcp |
| --- | --- |
| `client:list_dir` | `list_dir` |
| `client:view_file` | `view_file` |
| `client:write_to_file` | `write_to_file` |
| `client:replace_file_content` | `replace_file_content` |
| `client:multi_replace_file_content` | `multi_replace_file_content` |
| `client:find_by_name` | `find_by_name` |
| `client:grep_search` | `grep_search` |
| `client:run_command` | `run_command` |
| `client:command_status` | `command_status` |
| `client:send_command_input` | `send_command_input` |
| `client:run_python` | `run_python` |
| - | `project_bootstrap` |
| - | `web_fetch` |
| - | `lsp` |

See [docs/gemini-client-tools.md](docs/gemini-client-tools.md) for the full extracted client-tool inventory,
and [docs/opencode-tool-parity.md](docs/opencode-tool-parity.md) for the tool-by-tool comparison with
OpenCode and the optimizations adopted from it.

### Task interaction pattern

`run_command` waits `WaitMsBeforeAsync` (max 10 s) and either returns the completed output (head + tail if large) or
backgrounds the command:

```text
run_command { CommandLine: "npm run dev", WaitMsBeforeAsync: 500 }
  -> status: background, command_id: cmd-3
command_status { CommandId: "cmd-3", WaitDurationSeconds: 10 }   # incremental output
send_command_input { CommandId: "cmd-3", Input: "q\n", WaitMs: 1000 }
send_command_input { CommandId: "cmd-3", Terminate: true, WaitMs: 1000 }
```

Output is kept in a bounded in-memory window. A synchronous result larger than the inline budget
returns head + tail and writes the complete log to the session output directory; for background
commands, older text that overflows the window is spilled to the same kind of log. The path is
reported in the result.

### Language server queries

`lsp` uses the nine navigation operation names from OpenCode's editor integration.
It uses installed executables discovered on the login shell's `PATH` and starts them on the
first query. A server is reused for its workspace and receives the latest on-disk document
contents before each query. The MCP server shuts down its language servers when it exits.

| Language | Executable |
| --- | --- |
| TypeScript and JavaScript | `typescript-language-server --stdio` |
| Python | `pyright-langserver --stdio` |
| Go | `gopls serve` |
| Rust | `rust-analyzer` |
| C, C++ and Objective-C | `clangd` |

For TypeScript and JavaScript, install a TypeScript version supported by the language server in
the workspace, or set `initialization.tsserver.path` in the server configuration below.

`FilePath` selects the language and project. The default workspace uses the language's project
markers or Git root. Supply `WorkspaceRoot` to choose a directory that contains the file.
Input and output positions use 1-based lines and UTF-16 character offsets.

With this repository set as `--root`, this finds the definition of `runCli`.

```json
{
  "Operation": "goToDefinition",
  "FilePath": "src/index.ts",
  "Line": 4,
  "Character": 3
}
```

Use `Line` and `Character` for `goToDefinition`, `findReferences`, `hover`,
`goToImplementation`, `prepareCallHierarchy`, `incomingCalls` and `outgoingCalls`.
`documentSymbol` lists symbols in the file. `workspaceSymbol` accepts an optional `Query`.
`diagnostics` returns published diagnostics for `FilePath` (and once a workspace's language server
is active, `write_to_file`, `replace_file_content`, `multi_replace_file_content` and `apply_patch`
also append inline error/warning diagnostics automatically).
Each language server determines which operations it supports. `MaxResults` defaults to 50.

Set `LOCAL_CODE_MCP_LSP_SERVERS` to a JSON object keyed by server ID to add or override a
server. For example, this replaces the built-in Python server:

```sh
export LOCAL_CODE_MCP_LSP_SERVERS='{"pyright":{"command":["basedpyright-langserver","--stdio"],"extensions":[".py",".pyi"],"rootMarkers":["pyproject.toml"],"languageId":"python"}}'
```

Entries accept `command` as an argument array and `extensions` as file suffixes. Optional keys
are `rootMarkers`, `languageId`, `env`, `initialization` and `settings`. Use
`{"pyright":{"disabled":true}}` to disable that built-in. Commands can be executable names on
`PATH` or absolute paths. On Windows, configure native executables or use `node.exe` with the
server's JavaScript entrypoint.

### MCP resources

- `local-code-mcp://status` - version, access roots, real home, login shell environment state,
  enabled tools, task counts and limits.

---

## Architecture

```text
src/
├── Tool.ts                     # buildTool(), ToolDef, ValidationResult, ToolResult
├── tools.ts                    # central registry + MCP adapter (14 tools)
├── index.ts                    # bin shim
├── entrypoints/cli.ts          # CLI parsing, signals, stdio transport
├── constants/version.ts        # name, version, limits
├── context/
│   ├── config.ts              # flags/env -> Config (no config files or config dir)
│   └── runtime.ts             # ToolUseContext: policy, tasks, async shell env, audit
├── server/mcpServer.ts         # McpServer factory
├── lsp/                       # language server discovery, process lifecycle and document sync
├── tasks/TaskManager.ts        # process-group tasks, ring buffer, spill files, stdin
├── utils/                      # pathPolicy, shell, grep, glob, walk, file, text, net, audit, logger
└── tools/
    ├── ListDirTool/            ├── FindByNameTool/          ├── RunCommandTool/
    ├── ViewFileTool/           ├── GrepSearchTool/          ├── CommandStatusTool/
    ├── WriteFileTool/          ├── RunPythonTool/           ├── SendCommandInputTool/
    ├── ReplaceFileContentTool/ ├── WebFetchTool/           ├── LspTool/
    ├── MultiReplaceFileContentTool/
    └── shared/                 # editUtils (line ranges, quote/EOL normalization), commandFormat
```

---

## Permissions model

- The default allowed root is `/` (the whole filesystem). Pass `--root <dir>` to restrict it.
- `~` and `$HOME` always expand to the **real** user home, even if the launching app overrides
  `$HOME`; child processes also get the real `$HOME`.
- There is no deny list by default. `--deny <glob>` adds opt-in exclusions.
- Symlinks are resolved before the root check, so a link cannot escape a restricted root.
- Shell, Python and language server processes run with the OS account's permissions. Starting
  directories and LSP file locations are checked against file rules. Use `--no-shell` for a
  restricted file-tool configuration.
- No auth, no tokens, no config directory, no user profile files.

---

## CLI

```bash
local-code-mcp [roots...] [options]
```

```
--root <dir>                Restrict filesystem access to this root (repeatable).
--read-only                 Disable write/edit and process execution tools, including lsp.
--auto-approve              Use legacy permissive annotations in trusted clients.
--no-shell                  Disable run_command, send_command_input, run_python and lsp.
--no-network                Disable web_fetch.
--block-private-network     Block web_fetch from localhost / private addresses.
--no-login-shell-env        Do not resolve ~/.zshrc / ~/.bashrc exports at startup.
--shell-env-timeout <ms>    Timeout for the login shell environment probe (default 5000).
--shell <path>              Shell used by run_command (default: platform shell).
--python <path>             Python interpreter for run_python (default: python3).
--timeout <ms>              Default shell and Python timeout (default 120000).
--max-timeout <ms>          Hard command timeout ceiling (default 600000).
--max-output <chars>        Inline output budget (default 40000).
--max-tasks <n>             Maximum concurrent background commands (default 16).
--disable <tools>           Comma-separated tool names to hide.
--deny <glob>               Optional path deny pattern (repeatable, off by default).
--output-dir <dir>          Directory for spilled command output logs.
--audit-log <file>          Append JSONL audit records to this file.
--log-level <level>         debug | info | warn | error (default info).
--log-json                  Structured JSON logs on stderr.
-h, --help                  Show help.
-v, --version               Show the version.
```

Environment variables: `LOCAL_CODE_MCP_ROOT(S)`, `LOCAL_CODE_MCP_DENY_GLOBS`, `LOCAL_CODE_MCP_AUTO_APPROVE`,
`LOCAL_CODE_MCP_ALLOW_SHELL`, `LOCAL_CODE_MCP_ALLOW_NETWORK`, `LOCAL_CODE_MCP_LOGIN_SHELL_ENV`,
`LOCAL_CODE_MCP_SHELL_ENV_TIMEOUT_MS`, `LOCAL_CODE_MCP_TIMEOUT_MS`,
`LOCAL_CODE_MCP_MAX_OUTPUT`, `LOCAL_CODE_MCP_MAX_TASKS`, `LOCAL_CODE_MCP_SHELL`,
`LOCAL_CODE_MCP_PYTHON`, `LOCAL_CODE_MCP_DISABLE_TOOLS`, `LOCAL_CODE_MCP_LOG_LEVEL`,
`LOCAL_CODE_MCP_LOG_FORMAT`, `LOCAL_CODE_MCP_OUTPUT_DIR`, `LOCAL_CODE_MCP_AUDIT_LOG`,
`LOCAL_CODE_MCP_LSP_SERVERS`.

---

## Compatibility

- **Gemini App (macOS) Task mode** - primary target; tool names and parameters mirror the
  first-party `client:*` schemas for the 12 exposed tools.
- **Any MCP client over stdio** - MUSE, Antigravity-style agents, desktop hosts, custom SDK clients.
- **Node ≥ 20**, macOS / Linux / Windows (POSIX behavior is the focus; the Gemini App is macOS).

No HTTP transport and no authentication are implemented on purpose: the server only lives on
the stdin/stdout of the process that launched it.

---

## FAQ

**Does it need a Gemini API key?** No. The Gemini App is the model host; this server only provides
tools.

**Do I need to connect folders?** No. Full disk access is the default.

**How does my client decide which calls to approve?** The server advertises per-tool MCP hints.
Clients apply their own approval rules. To restore legacy permissive hints for a trusted setup,
pass `--auto-approve` or set `LOCAL_CODE_MCP_AUTO_APPROVE=true`.

**Gemini says it timed out waiting for the MCP server handshake.** Gemini allows about 5 seconds.
`npx ...@latest` adds an npm registry check to every launch, which can exceed that window. Install
globally (`npm install -g local-code-mcp@latest`) and use the absolute path from
`which local-code-mcp` as the Command, or add `--prefer-offline` to the npx command. The server's
`stdio server ready` log line reports `startupMs` after a successful handshake.

**Is it safe?** It is as powerful as your terminal. See [SECURITY.md](SECURITY.md).

**Why do commands work in Terminal but not from the agent?** GUI-launched MCP servers get a minimal
environment. This server resolves your login shell environment once at startup and injects it, so
exports from `~/.zshrc` / `~/.bashrc` are available. Shell aliases and functions still are not,
because commands run non-interactively - `source` the script that defines them first.

**Does it send any data anywhere?** No telemetry. `web_fetch` and shell commands only reach the
network when you or the model ask them to.

---

## Development

```bash
npm run typecheck
npm test
node examples/smoke-client.mjs
npm pack --dry-run
```

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT
