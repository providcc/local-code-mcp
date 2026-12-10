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
        resources: {},
      },
    }
  );

  registerAllTools(server, ctx);

  server.registerResource(
    "status",
    `${SERVER_NAME}://status`,
    {
      title: "Server status",
      description:
        "Version, access roots, real home, login shell environment state, enabled tools, tasks and limits.",
      mimeType: "application/json",
    },
    async (uri) => {
      await ctx.ensureShellEnv();
      return {
        contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(ctx.status(), null, 2) }],
      };
    }
  );

  return server;
}
