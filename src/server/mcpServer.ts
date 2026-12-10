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
      description: "Access roots, auto-approval mode, sandbox diagnostics, enabled tools, limits and background tasks.",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(ctx.status(), null, 2),
        },
      ],
    })
  );

  server.registerResource(
    "project",
    `${SERVER_NAME}://project`,
    {
      title: "Project context",
      description: "Working directory, detected GEMINI.md/AGENTS.md, manifests and Git HEAD.",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(ctx.projectInfo(), null, 2),
        },
      ],
    })
  );

  server.registerResource(
    "todos",
    `${SERVER_NAME}://todos`,
    {
      title: "Session todos",
      description: "The current todo list managed by the todo_write tool.",
      mimeType: "text/plain",
    },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: "text/plain", text: ctx.todos.format() }],
    })
  );

  return server;
}
