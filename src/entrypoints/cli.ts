import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { SERVER_NAME, VERSION } from "../constants/version.js";
import { ConfigError, HELP_TEXT, parseConfig } from "../context/config.js";
import { ToolUseContext } from "../context/runtime.js";
import { createMcpServer } from "../server/mcpServer.js";

export async function runCli(argv: string[] = process.argv.slice(2)): Promise<void> {
  const startedAt = Date.now();
  if (argv.includes("-h") || argv.includes("--help")) {
    process.stdout.write(HELP_TEXT);
    return;
  }
  if (argv.includes("-v") || argv.includes("--version")) {
    process.stdout.write(`${SERVER_NAME} ${VERSION}\n`);
    return;
  }

  let ctx: ToolUseContext;
  try {
    const config = parseConfig(argv);
    ctx = new ToolUseContext(config);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${SERVER_NAME}: ${message}\n`);
    process.exit(err instanceof ConfigError ? 2 : 1);
  }

  const server = createMcpServer(ctx);
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const shutdown = async (signal?: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    ctx.logger.debug("shutting down", { signal });
    try {
      await server.close();
    } catch {
      // Ignore close errors.
    }
    await ctx.shutdown();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.stdin.on("end", () => void shutdown("stdin-end"));

  await server.connect(transport);
  ctx.logger.info("stdio server ready", {
    version: VERSION,
    startupMs: Date.now() - startedAt,
    roots: ctx.policy.roots.join(","),
    autoApprove: ctx.config.autoApprove,
  });
}
