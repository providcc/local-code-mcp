# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project adheres to
[Semantic Versioning](https://semver.org/).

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
