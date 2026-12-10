# Gemini task-mode `client:*` tools (extracted)

Reference notes from inspecting **Gemini for macOS 1.153.4.1690** on 2026-12-10:

- `/Applications/Gemini.app/Contents/Resources/FirstPartyToolSchemas.bundle/*.json`
  (`client_workspace_agent`, `device_tools_agent`, `desktop_browser_tools_agent`,
  `desktop_computer_use_agent`)
- prompt/schema strings in the app binary (`client:*` tool names, `run_command` schema,
  `manage_task` hints, folder sandbox rules)

Task mode addresses client-side capabilities as `client:<tool>`. Custom local MCP servers are
separate: their tools are namespaced (`custom_local_mcp__<server>:<tool>`) and run in Task mode (or
when `@`-mentioned). `local-code-mcp` re-implements the de-sandboxable subset with the same names
and parameter casing so a task-mode model can call it directly.

## `device_tools_agent` → implemented by local-code-mcp

| client tool | local-code-mcp | notes |
| --- | --- | --- |
| `list_dir` | `list_dir` | `Offset`/`MaxEntries` paging |
| `view_file` | `view_file` | text + images; StartLine/EndLine; PDF extraction hint |
| `write_to_file` | `write_to_file` | `Overwrite` defaults to false |
| `replace_file_content` | `replace_file_content` | line range + exact match with look-alike/whitespace tolerance and miss hints |
| `multi_replace_file_content` | `multi_replace_file_content` | JSON chunks, atomic |
| `find_by_name` | `find_by_name` | bounded output |
| `grep_search` | `grep_search` | ripgrep-backed; optional hidden files |
| `find_folders` | — | not needed: full disk access is already granted |
| `connect_folders` | — | not needed: never ask the user to connect a folder |
| `run_command` | `run_command` | backgrounding + `command_id`; full log on overflow |
| `command_status` | `command_status` | incremental output, wait ≤ 45 s |
| `send_command_input` | `send_command_input` | stdin / terminate |
| `run_python` | `run_python` | stateless snippet, bounded head + tail output |
| `manage_task` | — | use `command_status` / `send_command_input` instead |
| `paste_to_cursor`, `generate_and_paste`, `close_stream` | — | disabled in the app itself |

`manage_task` (task scheduling/inspection/kill) is covered by `command_status` and
`send_command_input` for background commands; folder request tools are unnecessary because
`local-code-mcp` already has full disk access.

## `client_workspace_agent` → stays client-side

`download_from_drive`, `export_from_drive`, `upload_to_drive` require the user's Google account
and the app's Drive integration. `local-code-mcp` intentionally has no auth; use the app tools for
Drive, or the shell/`gcloud` if configured.

## `desktop_browser_tools_agent` → stays client-side

`browser_list_pages`, `browser_new_page`, `browser_select_page`, `browser_navigate`,
`browser_snapshot`, `browser_find`, `browser_scroll`, `browser_click`, `browser_fill`,
`browser_fill_form`, `browser_wait_for`, `browser_handle_dialog`, `browser_evaluate_script`.
These drive the app's in-app browser / CUA window. From this MCP, use `web_fetch` for content and
`run_command` for Playwright/Puppeteer if a real browser is needed.

## `desktop_computer_use_agent` → stays client-side

`click`, `double_click`, `triple_click`, `right_click`, `middle_click`, `mouse_down`, `mouse_up`,
`move`, `drag_and_drop`, `scroll`, `type`, `press_key`, `key_down`, `key_up`, `hotkey`, `wait`,
`take_screenshot`, `open_app`, `read_screen`, `read_som`, `click_element`, `get_clipboard`,
`set_clipboard`, `run_applescript`, `run_script`.

These need macOS Accessibility / Screen Recording grants and are already available to the app.
This MCP's shell can invoke the same primitives (`osascript`, `screencapture`, `open`) when the
user has granted those permissions to the terminal/MCP host.

## MCP bridge tools → client-side by nature

`client:list_mcp_servers`, `client:run_mcp_tool`, `client:execute_mcp` let the model call *other*
MCP servers through the app. An MCP server cannot act as a client for other servers, so
`local-code-mcp` does not re-implement them.

## Sandbox behavior of the client tools

From the app's own tool descriptions:

- `run_command` / `run_python`: `$HOME` is the **agent** home (not the user's), always-writable
  dirs are `$HOME`, `$GEMINI_WORKSPACE_DIR`, `/tmp`, `/var`; user folders only after connection;
  network blocked unless `RequiresNetworkAccess: true` (which requires user approval); pasteboard,
  `screencapture`, `ps`/`killall`/`pkill` and `.app` executables blocked.
- `write_to_file`, `view_file`, `replace_file_content`, ...: restricted to connected folders.
- `connect_folders`: user approval per folder.

`local-code-mcp` removes exactly these restrictions (see the main README).
