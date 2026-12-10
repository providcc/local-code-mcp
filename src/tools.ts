import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolUseContext } from "./context/runtime.js";
import type { ToolName } from "./context/config.js";
import { errorResult, type ToolDef, type ToolShape } from "./Tool.js";
import { ListDirTool } from "./tools/ListDirTool/ListDirTool.js";
import { ViewFileTool } from "./tools/ViewFileTool/ViewFileTool.js";
import { WriteFileTool } from "./tools/WriteFileTool/WriteFileTool.js";
import { ReplaceFileContentTool } from "./tools/ReplaceFileContentTool/ReplaceFileContentTool.js";
import { MultiReplaceFileContentTool } from "./tools/MultiReplaceFileContentTool/MultiReplaceFileContentTool.js";
import { FindByNameTool } from "./tools/FindByNameTool/FindByNameTool.js";
import { GrepSearchTool } from "./tools/GrepSearchTool/GrepSearchTool.js";
import { FindFoldersTool } from "./tools/FindFoldersTool/FindFoldersTool.js";
import { ConnectFoldersTool } from "./tools/ConnectFoldersTool/ConnectFoldersTool.js";
import { RunCommandTool } from "./tools/RunCommandTool/RunCommandTool.js";
import { CommandStatusTool } from "./tools/CommandStatusTool/CommandStatusTool.js";
import { SendCommandInputTool } from "./tools/SendCommandInputTool/SendCommandInputTool.js";
import { RunPythonTool } from "./tools/RunPythonTool/RunPythonTool.js";
import { ManageTaskTool } from "./tools/ManageTaskTool/ManageTaskTool.js";
import { WebFetchTool } from "./tools/WebFetchTool/WebFetchTool.js";
import { TodoWriteTool } from "./tools/TodoWriteTool/TodoWriteTool.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const ALL_TOOL_DEFS: ReadonlyArray<ToolDef<any>> = [
  ListDirTool,
  ViewFileTool,
  WriteFileTool,
  ReplaceFileContentTool,
  MultiReplaceFileContentTool,
  FindByNameTool,
  GrepSearchTool,
  FindFoldersTool,
  ConnectFoldersTool,
  RunCommandTool,
  CommandStatusTool,
  SendCommandInputTool,
  RunPythonTool,
  ManageTaskTool,
  WebFetchTool,
  TodoWriteTool,
];

/** Registers every enabled ToolDef on the MCP server. */
export function registerAllTools(server: McpServer, ctx: ToolUseContext): void {
  for (const tool of ALL_TOOL_DEFS) {
    if (!ctx.isToolEnabled(tool.name as ToolName)) continue;

    const description = typeof tool.description === "function" ? tool.description(ctx) : tool.description;
    const inputSchema: ToolShape =
      typeof tool.inputSchema === "function" ? tool.inputSchema(ctx) : tool.inputSchema;

    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description,
        inputSchema,
        annotations: ctx.toolAnnotations({
          readOnly: tool.isReadOnly,
          destructive: tool.isDestructive,
          idempotent: tool.isIdempotent,
          openWorld: tool.openWorld,
        }),
      },
      async (args) =>
        ctx.executeTool(tool.name, args, async () => {
          if (tool.validateInput) {
            const check = await tool.validateInput(args, ctx);
            if (!check.result) return errorResult(check.message);
          }
          return tool.call(args, ctx);
        })
    );
  }
}
