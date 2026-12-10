# Contributing

Thanks for helping improve `local-code-mcp`!

## Setup

```bash
git clone https://github.com/providcc/local-code-mcp.git
cd local-code-mcp
npm install
npm run build
npm test
```

Requires Node.js >= 20.

## Project layout

- `src/Tool.ts` – the `buildTool()` contract shared by every tool.
- `src/tools/<Name>Tool/` – one module per tool (implementation + schema + description).
- `src/tools.ts` – registry that adapts tool definitions to MCP.
- `src/context/` – configuration, runtime context, project discovery.
- `src/tasks/TaskManager.ts` – background process management.
- `src/utils/` – reusable helpers (path policy, shell, grep, glob, file, text, ...).
- `tests/` – `node:test` unit tests and a stdio MCP integration harness.

## Guidelines

- Keep the architecture: a new tool is a `buildTool()` definition registered in
  `src/tools.ts`, with Gemini-compatible parameter names where a `client:*` equivalent exists.
- Keep runtime dependencies focused on MCP, schema validation, HTTP and LSP.
- Never write to stdout in the server process – stdout is the MCP JSON-RPC stream. Use the
  logger (stderr).
- Add tests for behavior changes (`tests/unit.test.mjs`, `tests/mcp.test.mjs`).
- `npm run typecheck` must pass; the project uses `strict` plus `noUncheckedIndexedAccess`.

## Commit / PR

- Small, focused pull requests with a clear description and test evidence.
- By contributing you agree your work is licensed under the MIT license.

## Release

1. Set the same version in `package.json` and a new `## [x.y.z] - YYYY-MM-DD` section in
   `CHANGELOG.md`.
2. Commit and push `main`.
3. Create and push the release tag:

   ```bash
   git tag -a vX.Y.Z -m "local-code-mcp X.Y.Z"
   git push origin main vX.Y.Z
   ```

The `Publish to npm` workflow then verifies the tag against `package.json`, runs typecheck, tests
and the package smoke test, publishes to npm with provenance, and creates (or updates) the GitHub
Release using the matching CHANGELOG section. Re-running the workflow is safe: an already
published npm version is skipped, and the release notes are refreshed.
