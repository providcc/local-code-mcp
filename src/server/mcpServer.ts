import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SERVER_NAME, VERSION } from "../constants/version.js";
import type { ToolUseContext } from "../context/runtime.js";
import { registerAllTools } from "../tools.js";

export function createMcpServer(ctx: ToolUseContext): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: VERSION },
    {
      instructions: ctx.instructions(),
      capabilities: {
        tools: {},
      },
    }
  );

  registerAllTools(server, ctx);
  return server;
}
