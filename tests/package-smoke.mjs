import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const repo = fileURLToPath(new URL("../", import.meta.url));
const { version } = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "local-code-mcp-package-"));
const packDir = process.argv[2] ? path.resolve(process.argv[2]) : temporary;
const installedDir = path.join(temporary, "install");
const client = new Client({ name: "package-smoke", version: "1.0.0" });
const npm = (args, cwd) => execFileSync(process.execPath, [process.env.npm_execpath, ...args], {
  cwd,
  stdio: "inherit",
  timeout: 120_000,
});

try {
  const archive = path.join(packDir, `local-code-mcp-${version}.tgz`);
  npm(["pack", "--pack-destination", packDir], repo);
  fs.mkdirSync(installedDir);
  npm(["install", "--ignore-scripts", "--no-audit", "--no-fund", archive], installedDir);
  const bin = path.join(installedDir, "node_modules", ".bin", "local-code-mcp");
  assert.equal(execFileSync(bin, ["--version"], { encoding: "utf8", timeout: 10_000 }).trim(), `local-code-mcp ${version}`);
  await client.connect(new StdioClientTransport({ command: bin, args: ["--no-login-shell-env", "--root", installedDir] }));
  assert.equal(client.getServerVersion()?.version, version);
  const tools = (await client.listTools()).tools;
  for (const name of ["apply_patch", "lsp"]) assert.ok(tools.some((tool) => tool.name === name));
  process.stdout.write(`Installed package ${version}: bin and MCP handshake passed.\n`);
} finally {
  await client.close();
  fs.rmSync(temporary, { recursive: true, force: true });
}
