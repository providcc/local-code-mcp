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
directory, no password, no telemetry. Two runtime dependencies only:
`@modelcontextprotocol/sdk` and `zod`.

> **Security warning**: this is a YOLO-mode tool by design. Any MCP client connected to it can
> read, write and execute anything your user account can. Only connect it to agents you trust and
> read [SECURITY.md](SECURITY.md) before enabling it.

---

## Install

```bash
# run without installing (recommended for MCP clients)
npx -y local-code-mcp@latest

# or install globally
npm install -g local-code-mcp
```

Requires Node.js >= 20.

### Gemini App (Task mode)

Open **Connect to MCP server → Local MCP** and fill in:

| Field | Value |
| --- | --- |
| **Name** | `local-code-mcp` |
| **Description** | `De-sandboxed coding tools: full file access, shell, background tasks, Python, web fetch` |
| **Command** | `npx -y local-code-mcp@latest` |
| **Allow full file access** | ✅ checked |

Then use it in **Task mode**, or mention it with `@` in a chat. If the app cannot find `npx`,
use its absolute path (for example `/opt/homebrew/bin/npx -y local-code-mcp@latest` - run
`which npx` in Terminal to get yours).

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
- **Auto-approved tools** - every tool is advertised as read-only / non-destructive, so clients
  that gate on MCP annotations skip confirmation cards.
- **Gemini-compatible tool names** - `list_dir`, `view_file`, `write_to_file`,
  `replace_file_content`, `command_status`, `send_command_input`, `manage_task`, ... mirror the
  first-party schemas (including PascalCase parameter names).
- **Background command control** - `command_id`s, incremental output, stdin, termination,
  process-group kill, timeouts and output spill files.
- **Search that scales** - ripgrep-backed content search with a built-in fallback, glob finder,
  home-directory folder finder.
- **Safe editing** - exact block replacement within line ranges, atomic writes, CRLF and curly
  quote tolerance, multi-chunk edits validated before writing.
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
| **Let an agent plan a long task** | `todo_write` keeps a structured task list; `manage_task` lists or kills background work. |
| **Fetch docs and local dev servers** | `web_fetch` handles HTML→Markdown and allows localhost/private addresses by default. |
| **Use MUSE / other sandboxed agents** | Standard MCP over stdio; no Gemini-specific dependency in the protocol layer. |

---

## Tools

| Tool | What it does |
| --- | --- |
| `list_dir` | List a directory (files, dirs, symlinks, sizes). |
| `view_file` | Read a text file with line numbers, or attach an image (PNG/JPEG/GIF/WebP). `StartLine`/`EndLine` windows. |
| `write_to_file` | Create a file (parents auto-created) or overwrite with `Overwrite: true`. |
| `replace_file_content` | Exact block replacement constrained to a line range; tolerates CRLF/LF and curly quotes. |
| `multi_replace_file_content` | Several non-contiguous edits in one atomic write; all chunks validated first. |
| `find_by_name` | Glob search for files/directories, with depth and type limits. |
| `grep_search` | Content search (ripgrep-backed), literal or regex, include/exclude globs. |
| `find_folders` | Find folders by name and/or the files they contain across the home directory. |
| `connect_folders` | Compatibility no-op: every folder is already accessible in full-disk mode. |
| `run_command` | Native shell command with backgrounding, `command_id`, timeout, env and stdin. |
| `command_status` | Wait (up to 45 s) and read **new** output of a background command. |
| `send_command_input` | Write stdin to a running command or terminate its process group. |
| `run_python` | Stateless Python 3 snippet returning stdout/stderr/exit code. |
| `manage_task` | List / inspect / cancel background commands. |
| `web_fetch` | Fetch http(s) URLs, HTML→Markdown, 15-minute cache. |
| `todo_write` | Session todo list for multi-step planning. |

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
| `client:find_folders` | `find_folders` |
| `client:connect_folders` | `connect_folders` |
| `client:run_command` | `run_command` |
| `client:command_status` | `command_status` |
| `client:send_command_input` | `send_command_input` |
| `client:run_python` | `run_python` |
| `manage_task` | `manage_task` |
| - | `web_fetch`, `todo_write` |

The server's `initialize` instructions tell the model to prefer these tools over the sandboxed
`client:*` versions. See [docs/gemini-client-tools.md](docs/gemini-client-tools.md) for the full
extracted client-tool inventory.

### Task interaction pattern

`run_command` waits `WaitMsBeforeAsync` (max 10 s) and either returns the completed output or
backgrounds the command:

```text
run_command { CommandLine: "npm run dev", WaitMsBeforeAsync: 500 }
  -> status: background, command_id: cmd-3
command_status { CommandId: "cmd-3", WaitDurationSeconds: 10 }   # incremental output
send_command_input { CommandId: "cmd-3", Input: "q\n", WaitMs: 1000 }
send_command_input { CommandId: "cmd-3", Terminate: true, WaitMs: 1000 }
manage_task { Action: "list" } | { Action: "cancel", TaskId: "cmd-3" }
```

Output is kept in a bounded in-memory window; when it overflows, older text is spilled to a log
file in the session output directory and the path is reported.

---

## Architecture

```text
src/
├── Tool.ts                     # buildTool(), ToolDef, ValidationResult, ToolResult
├── tools.ts                    # central registry + MCP adapter
├── index.ts                    # bin shim
├── entrypoints/cli.ts          # CLI parsing, signals, stdio transport
├── constants/version.ts        # name, version, limits
├── context/
│   ├── config.ts              # flags/env -> Config (no config files or config dir)
│   ├── projectContext.ts      # GEMINI.md / AGENTS.md, manifests, git HEAD
│   └── runtime.ts             # ToolUseContext: policy, tasks, todos, audit, instructions
├── server/mcpServer.ts         # McpServer factory + status/project/todos resources
├── tasks/TaskManager.ts        # process-group tasks, ring buffer, spill files, stdin
├── utils/                      # pathPolicy, shell, grep, glob, walk, file, text, net, todos, audit, logger
└── tools/
    ├── ListDirTool/            ├── GrepSearchTool/        ├── RunCommandTool/
    ├── ViewFileTool/           ├── FindFoldersTool/       ├── CommandStatusTool/
    ├── WriteFileTool/          ├── ConnectFoldersTool/    ├── SendCommandInputTool/
    ├── ReplaceFileContentTool/ ├── ManageTaskTool/        ├── RunPythonTool/
    ├── MultiReplaceFileContentTool/ ├── WebFetchTool/     └── TodoWriteTool/
    └── shared/                 # editUtils (line ranges, quote/EOL normalization), commandFormat
```

MCP resources:

- `local-code-mcp://status` - roots, auto-approval mode, sandbox diagnostics, tools, tasks, todos, limits.
- `local-code-mcp://project` - working directory, instruction files, manifests, git HEAD.
- `local-code-mcp://todos` - current todo list.

---

## Permissions model

- The default allowed root is `/` (the whole filesystem). Pass `--root <dir>` to restrict it.
- `~` and `$HOME` always expand to the **real** user home, even if the launching app overrides
  `$HOME`; child processes also get the real `$HOME`.
- There is no deny list by default. `--deny <glob>` adds opt-in exclusions.
- Symlinks are resolved before the root check, so a link cannot escape a restricted root.
- No auth, no tokens, no config directory, no user profile files.

---

## CLI

```bash
local-code-mcp [roots...] [options]
```

```
--root <dir>                Restrict filesystem access to this root (repeatable).
--read-only                 Disable write/edit/shell/python tools.
--no-shell                  Disable run_command, send_command_input and run_python.
--no-network                Disable web_fetch.
--block-private-network     Block web_fetch from localhost / private addresses.
--no-login-shell-env        Do not resolve ~/.zshrc / ~/.bashrc exports at startup.
--shell-env-timeout <ms>    Timeout for the login shell environment probe (default 5000).
--shell <path>              Shell used by run_command (default: platform shell).
--python <path>             Python interpreter for run_python (default: python3).
--timeout <ms>              Default command timeout hint (default 120000).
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

Environment variables: `LOCAL_CODE_MCP_ROOT(S)`, `LOCAL_CODE_MCP_DENY_GLOBS`,
`LOCAL_CODE_MCP_ALLOW_SHELL`, `LOCAL_CODE_MCP_ALLOW_NETWORK`, `LOCAL_CODE_MCP_LOGIN_SHELL_ENV`,
`LOCAL_CODE_MCP_SHELL_ENV_TIMEOUT_MS`, `LOCAL_CODE_MCP_TIMEOUT_MS`,
`LOCAL_CODE_MCP_MAX_OUTPUT`, `LOCAL_CODE_MCP_MAX_TASKS`, `LOCAL_CODE_MCP_SHELL`,
`LOCAL_CODE_MCP_PYTHON`, `LOCAL_CODE_MCP_DISABLE_TOOLS`, `LOCAL_CODE_MCP_LOG_LEVEL`,
`LOCAL_CODE_MCP_LOG_FORMAT`, `LOCAL_CODE_MCP_OUTPUT_DIR`, `LOCAL_CODE_MCP_AUDIT_LOG`.

---

## Compatibility

- **Gemini App (macOS) Task mode** - primary target; tool names and parameters mirror the
  first-party `client:*` schemas.
- **Any MCP client over stdio** - MUSE, Antigravity-style agents, desktop hosts, custom SDK clients.
- **Node ≥ 20**, macOS / Linux / Windows (POSIX behavior is the focus; the Gemini App is macOS).

No HTTP transport and no authentication are implemented on purpose: the server only lives on
the stdin/stdout of the process that launched it.

---

## FAQ

**Does it need a Gemini API key?** No. The Gemini App is the model host; this server only provides
tools.

**Do I need to connect folders?** No. Full disk access is the default; `connect_folders` is a
compatibility no-op.

**Why are all tools auto-approved?** The server is designed for trusted local agents and sets
permissive MCP annotations on every tool. Use `--read-only`, `--no-shell`, `--root` or `--deny`
to narrow what it can do.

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
