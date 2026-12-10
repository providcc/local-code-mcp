#!/usr/bin/env node
import { runCli } from "./entrypoints/cli.js";

runCli().catch((err) => {
  process.stderr.write(`local-code-mcp: fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
