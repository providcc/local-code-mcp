#!/usr/bin/env node
/**
 * End-to-end smoke test for local-code-mcp using the official MCP client SDK.
 * It starts the built server over stdio and exercises the real machine:
 *   node examples/smoke-client.mjs
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverEntry = path.join(repoRoot, "dist", "index.js");
const transport = new StdioClientTransport({ command: process.execPath, args: [serverEntry] });
const client = new Client({ name: "smoke-client", version: "1.0.0" });

const text = (result) =>
  (result.content ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");

const show = (label, value, max = 400) => {
  const one = String(value).replace(/\n/g, "\n    ");
  console.log(`\n== ${label} ==\n    ${one.length > max ? `${one.slice(0, max)}...` : one}`);
};

const call = async (name, args) => {
  const result = await client.callTool({ name, arguments: args });
  return { result, text: text(result) };
};

await client.connect(transport);
console.log(`connected: ${JSON.stringify(client.getServerVersion())}`);
show("instructions", client.getInstructions?.() ?? "(none)", 300);

const { tools } = await client.listTools();
show("tools", tools.map((tool) => tool.name).join(", "));

const home = os.homedir();
const tmpFile = path.join(os.tmpdir(), `local-code-mcp-smoke-${crypto.randomBytes(4).toString("hex")}.txt`);

show("list_dir(home)", (await call("list_dir", { DirectoryPath: home })).text, 300);
show("view_file(/etc/hosts)", (await call("view_file", { AbsolutePath: "/etc/hosts", EndLine: 8 })).text);
show(
  "grep_search(repo src)",
  (await call("grep_search", { SearchPath: path.join(repoRoot, "src"), Query: "registerTool", MaxResults: 5 })).text
);

show(
  "run_command(version probe)",
  (
    await call("run_command", {
      CommandLine: "node --version; which python3; echo HOME=$HOME; pwd",
      WaitMsBeforeAsync: 10_000,
    })
  ).text
);
show("run_python", (await call("run_python", { Code: "import platform, os\nprint(platform.machine(), os.getcwd())" })).text);

show("write_to_file", (await call("write_to_file", { TargetFile: tmpFile, Content: "alpha\nbeta\ngamma\n" })).text);
show(
  "replace_file_content",
  (
    await call("replace_file_content", {
      TargetFile: tmpFile,
      TargetContent: "beta",
      ReplacementContent: "BETA",
      StartLine: 2,
      EndLine: 2,
    })
  ).text
);
show("view_file(edited tmp)", (await call("view_file", { AbsolutePath: tmpFile })).text);

show(
  "apply_patch",
  (
    await call("apply_patch", {
      Patch: `*** Begin Patch
*** Update File: ${tmpFile}
@@
 alpha
-BETA
+BETA-PATCHED
 gamma
*** End Patch`,
    })
  ).text
);
show("view_file(patched tmp)", (await call("view_file", { AbsolutePath: tmpFile })).text);
fs.rmSync(tmpFile, { force: true });

show("run_command(Tty)", (await call("run_command", { CommandLine: "tty; echo tty-ok", WaitMsBeforeAsync: 10_000, Tty: true })).text, 250);

const port = 18000 + Math.floor(Math.random() * 2000);
const server = await call("run_command", {
  CommandLine: `python3 -m http.server ${port} --bind 127.0.0.1 --directory /tmp`,
  WaitMsBeforeAsync: 700,
});
const commandId = server.text.match(/command_id: (cmd-\d+)/)?.[1];
show("run_command(background http server)", server.text);
if (commandId) {
  show("web_fetch(localhost)", (await call("web_fetch", { Url: `http://127.0.0.1:${port}/` })).text, 200);
  show("send_command_input(terminate)", (await call("send_command_input", { CommandId: commandId, Terminate: true, WaitMs: 1000 })).text);
}

await client.close();
console.log("\nsmoke test complete");
