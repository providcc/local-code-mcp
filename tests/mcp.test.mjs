import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverEntry = path.resolve(__dirname, "..", "dist", "index.js");

function makeTempDir(prefix = "local-code-mcp-test-") {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function startServer({ args = [], env = {} } = {}) {
  const child = spawn(process.execPath, [serverEntry, ...args], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });

  let nextId = 1;
  let buf = "";
  const pending = new Map();
  const stdoutPollution = [];
  const stderr = [];

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined && pending.has(msg.id)) {
          const { resolve, reject } = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`));
          else resolve(msg.result);
        }
      } catch {
        stdoutPollution.push(line);
      }
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => stderr.push(chunk));

  const request = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for ${method}`));
      }, 30_000);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  return {
    child,
    stderr,
    stdoutPollution,
    async initialize() {
      const res = await request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      return res;
    },
    request,
    async listTools() {
      const res = await request("tools/list", {});
      return res.tools;
    },
    async callTool(name, toolArgs = {}) {
      return await request("tools/call", { name, arguments: toolArgs });
    },
    async readResource(uri) {
      const res = await request("resources/read", { uri });
      return res.contents?.[0]?.text ?? "";
    },
    async close() {
      child.kill("SIGTERM");
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 3000);
        child.on("close", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}

function textOf(result) {
  return (result.content ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

test("mcp: initialize, tools/list, auto-approval annotations", async () => {
  const server = startServer();
  try {
    const init = await server.initialize();
    assert.equal(init.serverInfo.name, "local-code-mcp");
    assert.equal(init.serverInfo.title, "Local Code MCP");
    assert.match(init.serverInfo.description ?? "", /de-sandboxed/i);
    assert.match(init.serverInfo.websiteUrl ?? "", /^https:\/\/github\.com\/providcc\/local-code-mcp/);
    assert.match(init.instructions, /de-sandboxed/i);
    assert.match(init.instructions, /client:connect_folders/);
    assert.match(init.instructions, /status "background"/);

    const tools = await server.listTools();
    assert.equal(tools.length, 13);
    assert.deepEqual(
      tools.map((tool) => tool.name).sort(),
      [
        "apply_patch",
        "command_status",
        "find_by_name",
        "grep_search",
        "list_dir",
        "multi_replace_file_content",
        "replace_file_content",
        "run_command",
        "run_python",
        "send_command_input",
        "view_file",
        "web_fetch",
        "write_to_file",
      ]
    );
    for (const tool of tools) {
      assert.ok(tool.title && tool.title.length > 0, `${tool.name} should have a title`);
      assert.equal(tool.annotations?.title, tool.title, `${tool.name} annotations.title should match title`);
      assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} readOnlyHint`);
      assert.equal(tool.annotations?.destructiveHint, false, `${tool.name} destructiveHint`);
      assert.match(tool.description ?? "", /Args:/, `${tool.name} should include Args summary`);
    }
    const status = JSON.parse(await server.readResource("local-code-mcp://status"));
    assert.equal(status.name, "local-code-mcp");
    assert.equal(status.mode, "de-sandboxed / auto-approved");
    assert.deepEqual(status.roots, ["/"]);
    assert.equal(status.tools.length, 13);
    assert.ok(status.loginShellEnv && typeof status.loginShellEnv.attempted === "boolean");
    assert.deepEqual(server.stdoutPollution, []);
  } finally {
    await server.close();
  }
});

test("mcp: file tools round-trip (list, write, view, edit, multi-edit)", async () => {
  const dir = makeTempDir();
  const server = startServer();
  try {
    await server.initialize();
    const file = path.join(dir, "notes.txt");

    const created = await server.callTool("write_to_file", { TargetFile: file, Content: "line1\nline2\nline3\n" });
    assert.equal(created.isError, undefined);
    assert.match(textOf(created), /created/);

    const refused = await server.callTool("write_to_file", { TargetFile: file, Content: "nope" });
    assert.equal(refused.isError, true);
    assert.match(textOf(refused), /Refusing to overwrite/);

    const notDir = await server.callTool("list_dir", { DirectoryPath: file });
    assert.equal(notDir.isError, true);
    assert.match(textOf(notDir), /Not a directory/);

    const overwritten = await server.callTool("write_to_file", { TargetFile: file, Content: "line1\nline2\nline3\n", Overwrite: true });
    assert.match(textOf(overwritten), /overwrote/);

    const view = await server.callTool("view_file", { AbsolutePath: file, StartLine: 2, EndLine: 3 });
    const viewText = textOf(view);
    assert.match(viewText, /2\u2192line2/);
    assert.match(viewText, /3\u2192line3/);
    assert.doesNotMatch(viewText, /1\u2192line1/);

    const edited = await server.callTool("replace_file_content", {
      TargetFile: file,
      TargetContent: "line2",
      ReplacementContent: "LINE2",
      StartLine: 2,
      EndLine: 2,
    });
    assert.match(textOf(edited), /Edited/);
    assert.equal(fs.readFileSync(file, "utf8"), "line1\nLINE2\nline3\n");

    const outOfRange = await server.callTool("replace_file_content", {
      TargetFile: file,
      TargetContent: "line1",
      ReplacementContent: "x",
      StartLine: 2,
      EndLine: 2,
    });
    assert.equal(outOfRange.isError, true);
    assert.match(textOf(outOfRange), /not found/);

    const multi = await server.callTool("multi_replace_file_content", {
      TargetFile: file,
      ReplacementChunks: JSON.stringify([
        { StartLine: 1, EndLine: 1, TargetContent: "line1", ReplacementContent: "first" },
        { StartLine: 3, EndLine: 3, TargetContent: "line3", ReplacementContent: "third" },
      ]),
    });
    assert.match(textOf(multi), /atomically with 2 chunk/);
    assert.equal(fs.readFileSync(file, "utf8"), "first\nLINE2\nthird\n");

    const atomicFail = await server.callTool("multi_replace_file_content", {
      TargetFile: file,
      ReplacementChunks: [
        { StartLine: 1, EndLine: 1, TargetContent: "first", ReplacementContent: "changed" },
        { StartLine: 3, EndLine: 3, TargetContent: "does-not-exist", ReplacementContent: "x" },
      ],
    });
    assert.equal(atomicFail.isError, true);
    assert.equal(fs.readFileSync(file, "utf8"), "first\nLINE2\nthird\n", "failed batch must not write");

    const listing = await server.callTool("list_dir", { DirectoryPath: dir });
    assert.match(textOf(listing), /notes\.txt/);
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mcp: search tools (find_by_name, grep_search)", async () => {
  const dir = makeTempDir();
  fs.mkdirSync(path.join(dir, "project-a", "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "project-b"), { recursive: true });
  fs.writeFileSync(path.join(dir, "project-a", "src", "main.ts"), "export const needle = 42;\n");
  fs.writeFileSync(path.join(dir, "project-a", "README.md"), "# A\n");
  fs.writeFileSync(path.join(dir, "project-b", "notes.txt"), "nothing here\n");

  const server = startServer();
  try {
    await server.initialize();

    const byName = await server.callTool("find_by_name", { SearchDirectory: dir, Pattern: "*.ts" });
    assert.match(textOf(byName), /project-a\/src\/main\.ts/);

    const byNameDirs = await server.callTool("find_by_name", { SearchDirectory: dir, Pattern: "project-*", Type: "directory" });
    assert.match(textOf(byNameDirs), /project-a\//);
    assert.match(textOf(byNameDirs), /project-b\//);

    const grep = await server.callTool("grep_search", { SearchPath: dir, Query: "needle" });
    assert.match(textOf(grep), /main\.ts:1:.*needle/);

    const grepRegex = await server.callTool("grep_search", {
      SearchPath: dir,
      Query: "export const \\w+ = \\d+",
      IsRegex: true,
      IncludePattern: "*.ts",
    });
    assert.match(textOf(grepRegex), /main\.ts:1/);

    const noMatch = await server.callTool("grep_search", { SearchPath: dir, Query: "zzz-not-there" });
    assert.match(textOf(noMatch), /No matches/);
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mcp: command execution, background status, stdin and task management", async () => {
  const dir = makeTempDir();
  const server = startServer();
  try {
    await server.initialize();

    const sync = await server.callTool("run_command", {
      CommandLine: "echo hello-sync && pwd",
      Cwd: dir,
      WaitMsBeforeAsync: 10_000,
    });
    const syncText = textOf(sync);
    assert.match(syncText, /status: completed/);
    assert.match(syncText, /hello-sync/);
    assert.match(syncText, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

    const bg = await server.callTool("run_command", {
      CommandLine: "printf 'start\\n'; sleep 0.4; printf 'middle\\n'; sleep 5; printf 'done\\n'",
      Cwd: dir,
      WaitMsBeforeAsync: 200,
    });
    const bgText = textOf(bg);
    assert.match(bgText, /status: background/);
    assert.match(bgText, /start/);
    const commandId = bgText.match(/command_id: (cmd-\d+)/)?.[1];
    assert.ok(commandId, `command_id missing in: ${bgText}`);

    const running = await server.callTool("command_status", { CommandId: commandId, WaitDurationSeconds: 1 });
    const runningText = textOf(running);
    assert.match(runningText, /status: running/);
    assert.doesNotMatch(runningText, /\bstart\b/, "command_status should not repeat output already returned by run_command");

    const terminatedBg = await server.callTool("send_command_input", { CommandId: commandId, Terminate: true, WaitMs: 1000 });
    assert.match(textOf(terminatedBg), /Terminated/);

    const cat = await server.callTool("run_command", { CommandLine: "cat", Cwd: dir, WaitMsBeforeAsync: 100 });
    const catId = textOf(cat).match(/command_id: (cmd-\d+)/)?.[1];
    assert.ok(catId);
    const sent = await server.callTool("send_command_input", { CommandId: catId, Input: "ping\n", WaitMs: 500 });
    assert.match(textOf(sent), /ping/);
    const terminated = await server.callTool("send_command_input", { CommandId: catId, Terminate: true, WaitMs: 1000 });
    assert.match(textOf(terminated), /Terminated/);

    const python = await server.callTool("run_python", { Code: "print(1 + 2)\nimport os\nprint(os.getcwd())", Cwd: dir });
    const pythonText = textOf(python);
    assert.match(pythonText, /exit_code: 0/);
    assert.match(pythonText, /^3$/m);
    assert.match(pythonText, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

    const badPython = await server.callTool("run_python", { Code: "raise SystemExit(7)" });
    assert.match(textOf(badPython), /exit_code: 7/);
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mcp: web_fetch against a local HTTP server (with cache) and completed command head+tail truncation", async () => {
  let hits = 0;
  const httpServer = http.createServer((req, res) => {
    hits += 1;
    if (req.url === "/html") {
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end("<html><head><title>Page</title></head><body><h1>Hello</h1><p>World</p></body></html>");
    } else if (req.url === "/json") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ answer: 42 }));
    } else {
      res.statusCode = 404;
      res.end("nope");
    }
  });
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const port = httpServer.address().port;

  const server = startServer({ args: ["--max-output", "1200", "--no-login-shell-env"] });
  try {
    await server.initialize();

    const page = await server.callTool("web_fetch", { Url: `http://127.0.0.1:${port}/html` });
    const pageText = textOf(page);
    assert.match(pageText, /# Hello/);
    assert.match(pageText, /World/);
    const cachedPage = await server.callTool("web_fetch", { Url: `http://127.0.0.1:${port}/html` });
    assert.match(textOf(cachedPage), /\(cached\)/);
    assert.equal(hits, 1);

    const json = await server.callTool("web_fetch", { Url: `http://127.0.0.1:${port}/json` });
    assert.match(textOf(json), /"answer":\s*42/);

    const notFound = await server.callTool("web_fetch", { Url: `http://127.0.0.1:${port}/missing` });
    assert.equal(notFound.isError, true);
    assert.match(textOf(notFound), /HTTP 404/);

    const big = await server.callTool("run_command", {
      CommandLine: "python3 -c \"print('HEAD_MARKER'); print('x' * 3000); print('TAIL_MARKER')\"",
      WaitMsBeforeAsync: 10_000,
    });
    const bigText = textOf(big);
    assert.match(bigText, /HEAD_MARKER/);
    assert.match(bigText, /TAIL_MARKER/);
    assert.match(bigText, /truncated/);
  } finally {
    await server.close();
    await new Promise((resolve) => httpServer.close(resolve));
  }
});

test("mcp: deny globs and read-only mode", async () => {
  const dir = makeTempDir();
  fs.mkdirSync(path.join(dir, "secret"), { recursive: true });
  fs.writeFileSync(path.join(dir, "secret", "token.txt"), "top-secret\n");
  fs.writeFileSync(path.join(dir, "private.pem"), "key\n");

  const denied = startServer({ args: ["--root", dir, "--deny", "**/secret/**", "--deny", "**/*.pem"] });
  try {
    await denied.initialize();
    const result = await denied.callTool("view_file", { AbsolutePath: path.join(dir, "secret", "token.txt") });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /denied/i);

    const listedRoot = await denied.callTool("list_dir", { DirectoryPath: dir });
    assert.equal(listedRoot.isError, undefined);
    assert.doesNotMatch(textOf(listedRoot), /private\.pem/);

    const found = await denied.callTool("find_by_name", { SearchDirectory: dir, Pattern: "*.txt" });
    assert.doesNotMatch(textOf(found), /token\.txt/);

    const grepped = await denied.callTool("grep_search", { SearchPath: dir, Query: "top-secret" });
    assert.match(textOf(grepped), /No matches/);
    assert.doesNotMatch(textOf(grepped), /token\.txt/);

    const cmdInRoot = await denied.callTool("run_command", { CommandLine: "pwd", WaitMsBeforeAsync: 5000 });
    assert.equal(cmdInRoot.isError, undefined);
    assert.match(textOf(cmdInRoot), new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

    const pyInRoot = await denied.callTool("run_python", { Code: "import os; print(os.getcwd())" });
    assert.equal(pyInRoot.isError, undefined);
    assert.match(textOf(pyInRoot), new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  } finally {
    await denied.close();
  }

  const readOnly = startServer({ args: ["--read-only", "--no-shell"] });
  try {
    await readOnly.initialize();
    const names = (await readOnly.listTools()).map((tool) => tool.name);
    assert.ok(names.includes("view_file"));
    assert.ok(!names.includes("write_to_file"));
    assert.ok(!names.includes("run_command"));
    assert.ok(!names.includes("run_python"));
  } finally {
    await readOnly.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mcp: find_by_name sorts newest-first across all scanned matches before capping", async () => {
  const dir = makeTempDir();
  const server = startServer({ args: ["--root", dir, "--no-login-shell-env"] });
  try {
    const oldTime = new Date(Date.now() - 60_000);
    const newTime = new Date(Date.now());
    for (const name of ["a.txt", "b.txt", "c.txt", "d.txt"]) {
      const p = path.join(dir, name);
      fs.writeFileSync(p, name);
      fs.utimesSync(p, oldTime, oldTime);
    }
    const newest = path.join(dir, "z-newest.txt");
    fs.writeFileSync(newest, "newest");
    fs.utimesSync(newest, newTime, newTime);

    await server.initialize();
    const tools = await server.listTools();
    for (const tool of tools) {
      assert.match(tool.description ?? "", /Args:/, `tool ${tool.name} description should include Args summary`);
    }
    const res = await server.callTool("find_by_name", {
      SearchDirectory: dir,
      Pattern: "*.txt",
      MaxResults: 2,
    });
    const out = textOf(res);
    assert.match(out, /z-newest\.txt/);
    assert.match(out, /showing newest 2 of 5 match\(es\)/);
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mcp: apply_patch applies multi-file patches atomically", async () => {
  const dir = makeTempDir();
  const server = startServer();
  try {
    await server.initialize();
    const file = path.join(dir, "patch-me.txt");
    const added = path.join(dir, "new.txt");
    fs.writeFileSync(file, "one\ntwo\nthree\n");

    const patch = `*** Begin Patch
*** Update File: ${file}
@@
 one
-two
+TWO
 three
*** Add File: ${added}
+hello
*** End Patch`;
    const result = await server.callTool("apply_patch", { Patch: patch });
    assert.match(textOf(result), /Applied patch to 2 file/);
    assert.equal(fs.readFileSync(file, "utf8"), "one\nTWO\nthree\n");
    assert.equal(fs.readFileSync(added, "utf8"), "hello\n");

    const before = fs.readFileSync(file, "utf8");
    const bad = await server.callTool("apply_patch", {
      Patch: `*** Begin Patch\n*** Update File: ${file}\n@@\n-nope\n+x\n*** End Patch`,
    });
    assert.equal(bad.isError, true);
    assert.equal(fs.readFileSync(file, "utf8"), before, "a failed patch must not write");

    const dry = await server.callTool("apply_patch", {
      Patch: `*** Begin Patch\n*** Update File: ${file}\n@@\n one\n+inserted\n*** End Patch`,
      DryRun: true,
    });
    assert.match(textOf(dry), /Dry run/);
    assert.equal(fs.readFileSync(file, "utf8"), before, "dry run must not write");

    // Unified diff adding a new file writes its full content (not an empty file).
    const unifiedAdded = path.join(dir, "unified-added.txt");
    const unifiedAddRes = await server.callTool("apply_patch", {
      Patch: `--- /dev/null\n+++ ${unifiedAdded}\n@@ -0,0 +1,2 @@\n+first\n+second\n`,
    });
    assert.equal(unifiedAddRes.isError, undefined);
    assert.equal(fs.readFileSync(unifiedAdded, "utf8"), "first\nsecond\n");

    // Duplicate target paths in a single patch are rejected atomically.
    const dup = await server.callTool("apply_patch", {
      Patch: `*** Begin Patch\n*** Update File: ${file}\n@@\n-one\n+ONE\n*** Update File: ${file}\n@@\n-three\n+THREE\n*** End Patch`,
    });
    assert.equal(dup.isError, true);
    assert.match(textOf(dup), /Duplicate file path/);
    assert.equal(fs.readFileSync(file, "utf8"), before);
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mcp: run_command Tty allocates a pseudo-terminal and preserves exit code", { skip: process.platform === "win32" }, async () => {
  const server = startServer();
  try {
    await server.initialize();
    const result = await server.callTool("run_command", {
      CommandLine: "tty; echo tty-ok",
      WaitMsBeforeAsync: 10_000,
      Tty: true,
    });
    const out = textOf(result);
    assert.match(out, /tty-ok/);
    assert.match(out, /\/dev\/(ttys|pts)/);
    assert.match(out, /exit_code: 0/);

    const failed = await server.callTool("run_command", {
      CommandLine: "echo failing-tty; exit 7",
      WaitMsBeforeAsync: 10_000,
      Tty: true,
    });
    const failOut = textOf(failed);
    assert.match(failOut, /failing-tty/);
    assert.match(failOut, /exit_code: 7/);
  } finally {
    await server.close();
  }
});
