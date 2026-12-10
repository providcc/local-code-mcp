import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  SERVER_DESCRIPTION,
  SERVER_NAME,
  SERVER_TITLE,
  SERVER_WEBSITE_URL,
  VERSION,
} from "../constants/version.js";
import type { ToolUseContext } from "../context/runtime.js";
import { registerAllTools } from "../tools.js";

export function createMcpServer(ctx: ToolUseContext): McpServer {
  const server = new McpServer(
    {
      name: SERVER_NAME,
      title: SERVER_TITLE,
      version: VERSION,
      description: SERVER_DESCRIPTION,
      websiteUrl: SERVER_WEBSITE_URL,
    },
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
