# Security Policy

## Threat model

`local-code-mcp` is deliberately a **high-privilege local tool**. By design:

- It executes arbitrary shell commands and Python as your user.
- It starts installed language servers as your user. Language servers can load project plugins
  and access dependencies under the same OS permissions.
- It reads and writes anywhere on the filesystem (default root `/`).
- It fetches arbitrary http(s) URLs, including localhost / private network addresses.
- Tools advertise their effects by default. The optional `--auto-approve` flag advertises legacy
  permissive hints for trusted clients.

There is **no authentication layer** and there is no plan to add one. The trust boundary is the
stdio connection to the MCP client that launched the process: anything able to talk to this
server can act as you. Only connect it to clients and models you trust.

## Recommended hardening (optional)

The defaults are intentionally permissive, but every restriction is opt-in:

```bash
# Restrict files to a project root and exclude secrets
local-code-mcp --no-shell --root ~/src/app --deny '**/.env*' --deny '**/.ssh/**'

# Remove every mutating capability
local-code-mcp --read-only --no-shell --no-network

# Hide individual tools
local-code-mcp --disable run_command,run_python,lsp,web_fetch

# Keep an audit trail (JSONL; command lines and file contents are redacted)
local-code-mcp --audit-log ~/Library/Logs/local-code-mcp.jsonl
```

`--root` and `--deny` apply to the filesystem tools, LSP file inputs and returned file locations,
and the working directory when starting shell, Python or language server processes.
Those processes execute with the OS account's permissions.
When running inside Gemini App or another sandboxed client, grant "Allow full file access"
only to MCP servers you trust.

## What this server does not do

- No network listening socket, no HTTP transport, no remote access.
- No telemetry, no analytics, no phone-home.
- No credential storage, tokens, config directory or password prompt.
- No `sudo` escalation; commands run with the permissions of the launching user.

## Reporting a vulnerability

Please do not open a public issue for exploitable problems. Use GitHub's private vulnerability
reporting at <https://github.com/providcc/local-code-mcp/security/advisories/new> or email the
maintainers listed in the repository profile. Include a description, reproduction steps and the
affected version. We aim to acknowledge reports within a few days.

## Supported versions

Only the latest release receives security fixes.
