import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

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

test("mcp: initialize and advertise actual tool effects by default", async () => {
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
    assert.equal(tools.length, 15);
    assert.deepEqual(
      tools.map((tool) => tool.name).sort(),
      [
        "apply_patch",
        "command_status",
        "find_by_name",
        "grep_search",
        "list_dir",
        "lsp",
        "multi_replace_file_content",
        "project_bootstrap",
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
      assert.match(tool.description ?? "", /Args:/, `${tool.name} should include Args summary`);
    }
    const annotations = Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations]));
    for (const name of ["write_to_file", "apply_patch", "run_command", "run_python", "send_command_input", "lsp"]) {
      assert.equal(annotations[name].readOnlyHint, false, name);
      assert.equal(annotations[name].destructiveHint, true, name);
      assert.equal(annotations[name].idempotentHint, false, name);
    }
    assert.equal(annotations.run_command.openWorldHint, true);
    assert.equal(annotations.web_fetch.openWorldHint, true);
    assert.equal(annotations.view_file.readOnlyHint, true);
    const status = JSON.parse(await server.readResource("local-code-mcp://status"));
    assert.equal(status.name, "local-code-mcp");
    assert.equal(status.autoApprove, false);
    assert.deepEqual(status.roots, ["/"]);
    assert.equal(status.tools.length, 15);
    assert.ok(status.loginShellEnv && typeof status.loginShellEnv.attempted === "boolean");
    assert.deepEqual(server.stdoutPollution, []);
  } finally {
    await server.close();
  }
});

test("mcp: legacy approval hints are opt-in and instructions reflect disabled tools", async () => {
  const dir = makeTempDir();
  const server = startServer({ args: ["--root", dir, "--auto-approve", "--disable", "apply_patch,run_command,run_python,web_fetch"] });
  try {
    const init = await server.initialize();
    assert.match(init.instructions, /Web fetch: disabled/);
    assert.match(init.instructions, /execution tools disabled/);
    assert.doesNotMatch(init.instructions, /every path|apply_patch|run_command|run_python/);
    assert.ok((await server.listTools()).every((tool) => tool.annotations?.readOnlyHint));
    const status = JSON.parse(await server.readResource("local-code-mcp://status"));
    assert.equal(status.autoApprove, true);
    assert.equal(status.network.webFetch, false);
    assert.equal(status.shell, null);
    assert.equal(status.python, null);
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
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

    const paged = path.join(dir, "paged");
    fs.mkdirSync(paged);
    for (const name of ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"]) {
      fs.writeFileSync(path.join(paged, name), name);
    }
    const page = await server.callTool("list_dir", { DirectoryPath: paged, Offset: 3, MaxEntries: 2 });
    assert.match(textOf(page), /showing 3-4/);
    assert.match(textOf(page), /NextOffset=5/);
    const beyond = await server.callTool("list_dir", { DirectoryPath: paged, Offset: 99 });
    assert.equal(beyond.isError, true);
    assert.match(textOf(beyond), /beyond the end/);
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

    const bigPython = await server.callTool("run_python", {
      Code: "print('P_HEAD'); print('y' * 50000); print('P_TAIL')",
    });
    const bigPythonText = textOf(bigPython);
    assert.match(bigPythonText, /P_HEAD/);
    assert.match(bigPythonText, /P_TAIL/);
    assert.match(bigPythonText, /stdout truncated/);
    assert.ok(bigPythonText.length < 45_000, `run_python output should be bounded, got ${bigPythonText.length}`);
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
  const restricted = startServer({ args: ["--block-private-network", "--no-login-shell-env"] });
  try {
    await server.initialize();

    const page = await server.callTool("web_fetch", { Url: `http://127.0.0.1:${port}/html` });
    const pageText = textOf(page);
    assert.match(pageText, /# Hello/);
    assert.match(pageText, /World/);
    const cachedPage = await server.callTool("web_fetch", { Url: `http://127.0.0.1:${port}/html` });
    assert.match(textOf(cachedPage), /\(cached\)/);
    assert.equal(hits, 1);

    const rawHtml = await server.callTool("web_fetch", {
      Url: `http://127.0.0.1:${port}/html`,
      Format: "html",
      NoCache: true,
    });
    assert.match(textOf(rawHtml), /<h1>Hello<\/h1>/);
    const plainText = await server.callTool("web_fetch", {
      Url: `http://127.0.0.1:${port}/html`,
      Format: "text",
      NoCache: true,
    });
    assert.match(textOf(plainText), /Hello/);
    assert.doesNotMatch(textOf(plainText), /# Hello|<h1>/);
    assert.equal(hits, 3);
    const withFragment = await server.callTool("web_fetch", {
      Url: `http://127.0.0.1:${port}/html#section`,
    });
    assert.match(textOf(withFragment), /\(cached\)/);
    assert.equal(hits, 3, "fragments should not create separate cache entries");

    const credentials = await server.callTool("web_fetch", {
      Url: `http://user:pass@127.0.0.1:${port}/html`,
    });
    assert.equal(credentials.isError, true);
    assert.match(textOf(credentials), /credentials/);

    const json = await server.callTool("web_fetch", { Url: `http://127.0.0.1:${port}/json` });
    assert.match(textOf(json), /"answer":\s*42/);

    const notFound = await server.callTool("web_fetch", { Url: `http://127.0.0.1:${port}/missing` });
    assert.equal(notFound.isError, true);
    assert.match(textOf(notFound), /HTTP 404/);
    await restricted.initialize();
    const priorHits = hits;
    const blocked = await restricted.callTool("web_fetch", { Url: `http://127.0.0.1:${port}/html` });
    assert.equal(blocked.isError, true);
    assert.match(textOf(blocked), /Blocked private\/loopback address/);
    assert.equal(hits, priorHits);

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
    await restricted.close();
    await new Promise((resolve) => httpServer.close(resolve));
  }
});

test("mcp: a synchronous output overflow keeps the full log on disk", async () => {
  const outputDir = makeTempDir("local-code-mcp-spill-");
  const server = startServer({ args: ["--max-output", "1200", "--output-dir", outputDir, "--no-login-shell-env"] });
  try {
    await server.initialize();
    const result = await server.callTool("run_command", {
      CommandLine: "python3 -c \"print('HEAD_MARKER'); print('x' * 30000); print('TAIL_MARKER')\"",
      WaitMsBeforeAsync: 10_000,
    });
    const text = textOf(result);
    assert.match(text, /HEAD_MARKER/);
    assert.match(text, /TAIL_MARKER/);
    assert.match(text, /truncated/);
    const spillPath = text.match(/spilled to (.+?)\]/)?.[1];
    assert.ok(spillPath, `spill path missing in: ${text}`);
    const full = fs.readFileSync(spillPath, "utf8");
    assert.match(full, /HEAD_MARKER/);
    assert.match(full, /TAIL_MARKER/);
    assert.ok(full.length > 30_000, `expected the full log, got ${full.length} chars`);
  } finally {
    await server.close();
    fs.rmSync(outputDir, { recursive: true, force: true });
  }
});

test("mcp: deny globs and read-only mode", async () => {
  const dir = makeTempDir();
  fs.mkdirSync(path.join(dir, "secret"), { recursive: true });
  fs.writeFileSync(path.join(dir, "secret", "token.txt"), "top-secret\n");
  fs.writeFileSync(path.join(dir, "private.pem"), "key\n");
  fs.writeFileSync(path.join(dir, "public.txt"), "public information\n");
  fs.symlinkSync(path.join(dir, "secret", "token.txt"), path.join(dir, "link.txt"));

  const denied = startServer({ args: ["--root", dir, "--deny", "secret", "--deny", "**/*.pem"] });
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
    assert.doesNotMatch(textOf(grepped), /token\.txt|link\.txt/);
    if (process.env.LOCAL_CODE_MCP_TEST_REQUIRE_RG === "1") assert.match(textOf(grepped), /engine: rg/);
    const publicResult = await denied.callTool("grep_search", { SearchPath: dir, Query: "public information" });
    assert.match(textOf(publicResult), /public\.txt:1:public information/);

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
    assert.ok(!names.includes("lsp"));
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

    const invalidParent = `*** Begin Patch\n*** Update File: ${file}\n@@\n-one\n+ONE\n*** Add File: ${added}/child.txt\n+child\n*** End Patch`;
    for (const DryRun of [true, false]) {
      const invalid = await server.callTool("apply_patch", { Patch: invalidParent, DryRun });
      assert.equal(invalid.isError, true);
      assert.match(textOf(invalid), /not a directory/);
      assert.equal(fs.readFileSync(file, "utf8"), before);
    }

    const staleDelete = await server.callTool("apply_patch", {
      Patch: `--- ${file}\n+++ /dev/null\n@@ -1,3 +0,0 @@\n-one\n-two\n-three\n`,
    });
    assert.equal(staleDelete.isError, true);
    assert.equal(fs.readFileSync(file, "utf8"), before);
    const deleteFile = await server.callTool("apply_patch", {
      Patch: `--- ${file}\n+++ /dev/null\n@@ -1,3 +0,0 @@\n-one\n-TWO\n-three\n`,
    });
    assert.equal(deleteFile.isError, undefined);
    assert.equal(fs.existsSync(file), false);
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

test("mcp: text edits retain the encoding and view_file reports the next unseen line", async () => {
  const dir = makeTempDir();
  const server = startServer({ args: ["--root", dir, "--max-output", "1000", "--no-login-shell-env"] });
  try {
    await server.initialize();
    const p = path.join(dir, "utf16.txt");
    const encode = (text) => Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, "utf16le").swap16()]);
    fs.writeFileSync(p, encode("alpha\r\nbeta\r\ngamma\r\n"));
    const first = await server.callTool("replace_file_content", {
      TargetFile: p, TargetContent: "alpha", ReplacementContent: "ALPHA",
    });
    assert.equal(first.isError, undefined);
    const second = await server.callTool("multi_replace_file_content", {
      TargetFile: p, ReplacementChunks: [{ StartLine: 2, EndLine: 2, TargetContent: "beta", ReplacementContent: "BETA" }],
    });
    assert.equal(second.isError, undefined);
    const third = await server.callTool("apply_patch", {
      Patch: "*** Begin Patch\n*** Update File: utf16.txt\n@@\n-gamma\n+GAMMA\n*** End Patch",
    });
    assert.equal(third.isError, undefined);
    assert.deepEqual(fs.readFileSync(p), encode("ALPHA\r\nBETA\r\nGAMMA\r\n"));

    const longFile = path.join(dir, "many.txt");
    fs.writeFileSync(longFile, Array.from({ length: 100 }, (_, i) => `ROW ${i + 1} ${"x".repeat(90)}\n`).join(""));
    const firstPage = textOf(await server.callTool("view_file", { AbsolutePath: longFile }));
    const last = Number(firstPage.match(/lines 1-(\d+) of 100/)?.[1]);
    assert.ok(last > 0 && last < 100);
    assert.match(firstPage, new RegExp(`→ROW ${last} `));
    assert.match(firstPage, new RegExp(`NextStartLine=${last + 1}\\b`));
    const secondPage = textOf(await server.callTool("view_file", { AbsolutePath: longFile, StartLine: last + 1 }));
    assert.match(secondPage, new RegExp(`→ROW ${last + 1} `));
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mcp: command timeouts respect the configured default and ceiling", { skip: process.platform === "win32" }, async () => {
  const server = startServer({ args: ["--timeout", "150", "--max-timeout", "300", "--no-login-shell-env"] });
  try {
    await server.initialize();
    for (const [input, limit] of [[{}, 150], [{ TimeoutMs: 10_000 }, 300]]) {
      const stopped = textOf(await server.callTool("run_command", { CommandLine: "sleep 2", ...input }));
      assert.match(stopped, new RegExp(`timeout after ${limit}ms`));
      assert.doesNotMatch(stopped, /exit_code: 0/);
    }
    const python = textOf(await server.callTool("run_python", { Code: "import time\ntime.sleep(2)" }));
    assert.match(python, /timeout reached/);
    assert.doesNotMatch(server.stderr.join(""), /sleep 2/);
  } finally {
    await server.close();
  }
});

test("mcp: PTY forwards input and stops on termination, timeout, and server shutdown",
  { skip: process.platform === "win32" }, async () => {
    const server = startServer({ args: ["--no-login-shell-env"] });
    const getId = (text) => text.match(/command_id: (cmd-\d+)/)?.[1];
    const waitForExit = async (pid) => {
      const numericPid = Number(pid);
      let state = "";
      for (let attempt = 0; attempt < 40; attempt++) {
        const probe = spawnSync("ps", ["-p", pid, "-o", "stat="], { encoding: "utf8" });
        if (!probe.error && probe.status === 0 && typeof probe.stdout === "string") {
          state = probe.stdout.trim();
          if (state === "" || state.startsWith("Z")) return;
        } else {
          try {
            process.kill(numericPid, 0);
            state = "alive";
          } catch (err) {
            if (err && err.code === "ESRCH") return;
            state = err ? String(err.code || err.message) : "unknown";
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.fail(`PTY child ${pid} still running in state ${state}`);
    };
    try {
      await server.initialize();
      const repl = textOf(await server.callTool("run_command", {
        CommandLine: "IFS= read -r text; printf 'received: %s\\n' \"$text\"",
        Tty: true, WaitMsBeforeAsync: 150,
      }));
      const id = getId(repl);
      assert.ok(id);
      const input = textOf(await server.callTool("send_command_input", { CommandId: id, Input: "sample\n" }));
      assert.match(input, /received: sample/);
      assert.match(input, /exit_code: 0/);

      // Ignore SIGHUP to ensure the PTY runner actively signals the child's process group.
      const timeout = textOf(await server.callTool("run_command", {
        CommandLine: "trap '' HUP; echo worker=$$; exec sleep 5", Tty: true, TimeoutMs: 500,
      }));
      assert.match(timeout, /timeout after 500ms/);
      const timedWorker = timeout.match(/worker=(\d+)/)?.[1];
      assert.ok(timedWorker);
      await waitForExit(timedWorker);

      for (const stop of ["terminate", "close"]) {
        const waiting = textOf(await server.callTool("run_command", {
          CommandLine: "trap '' HUP; echo worker=$$; exec sleep 5", Tty: true, WaitMsBeforeAsync: 250,
        }));
        const worker = waiting.match(/worker=(\d+)/)?.[1];
        assert.ok(worker);
        if (stop === "terminate") {
          const result = textOf(await server.callTool("send_command_input", { CommandId: getId(waiting), Terminate: true }));
          assert.match(result, /status: stopped/);
        } else {
          await server.close();
        }
        await waitForExit(worker);
      }
    } finally {
      if (server.child.exitCode === null && server.child.signalCode === null) await server.close();
    }
  });

test("mcp: lsp supports navigation, synchronizes edits, filters paths and restarts exited servers", async () => {
  const dir = makeTempDir();
  const outside = makeTempDir("local-code-mcp-lsp-outside-");
  const workspace = path.join(dir, "demo");
  const trace = path.join(dir, "lsp-events.jsonl");
  fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
  fs.writeFileSync(path.join(workspace, "fixture.project"), "");
  fs.writeFileSync(path.join(workspace, "src", "main.fixture"), "😀original\r\nsecond line");
  const makeUri = (file) => {
    fs.writeFileSync(file, "symbol\n");
    return pathToFileURL(file).href;
  };
  const sharedUri = makeUri(path.join(workspace, "shared.fixture"));
  const deniedUri = makeUri(path.join(workspace, "ignored.fixture"));
  const outsideUri = makeUri(path.join(outside, "outside.fixture"));
  const fixture = JSON.stringify({
    fixture: {
      command: [process.execPath, path.join(__dirname, "fixtures", "lsp-server.mjs")],
      extensions: [".fixture"], rootMarkers: ["fixture.project"], languageId: "fixture",
      initialization: { trace, sharedUri, deniedUri, outsideUri },
      settings: { fixture: { mode: "configured" } },
    },
  });
  const server = startServer({
    args: ["--root", dir, "--deny", "**/ignored.fixture", "--no-login-shell-env"],
    env: { LOCAL_CODE_MCP_LSP_SERVERS: fixture },
  });
  const events = () => fs.readFileSync(trace, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const filePath = "demo/src/main.fixture";
  const call = (Operation, extra = {}) =>
    server.callTool("lsp", { Operation, FilePath: filePath, ...extra });
  const position = { Line: 1, Character: 3 };
  try {
    await server.initialize();
    assert.equal(fs.existsSync(trace), false, "LSP initializes on first use");
    const missingPosition = await call("hover");
    assert.equal(missingPosition.isError, true);
    assert.match(textOf(missingPosition), /requires both Line and Character/);
    const denied = await call("documentSymbol", { FilePath: "demo/ignored.fixture" });
    assert.equal(denied.isError, true);
    assert.equal(fs.existsSync(trace), false);

    const [definition, hover] = await Promise.all([call("goToDefinition", position), call("hover", position)]);
    assert.equal(definition.isError, undefined, textOf(definition));
    assert.match(textOf(definition), /"start":\{"line":1,"character":2}/);
    assert.match(textOf(hover), /0:2 v1 configured edit=false/);
    assert.match(textOf(hover), /😀original/);
    assert.deepEqual(events().map(({ event }) => event), ["initialize", "open"]);
    assert.equal(events()[0].rootUri, pathToFileURL(workspace).href);

    fs.writeFileSync(path.join(dir, filePath), "😀changed\n");
    const changed = await call("hover", position);
    assert.match(textOf(changed), /0:2 v2 configured edit=false/);
    assert.match(textOf(changed), /😀changed/);
    assert.equal(events().filter(({ event }) => event === "change").length, 1);

    const references = await call("findReferences", position);
    assert.match(textOf(references), /shared\.fixture/);
    assert.doesNotMatch(textOf(references), /outside\.fixture|ignored\.fixture/);
    const documentSymbols = await call("documentSymbol");
    assert.match(textOf(documentSymbols), /"name":"method".*"containerName":"parent"/);
    const capped = await call("documentSymbol", { MaxResults: 1 });
    assert.match(textOf(capped), /LSP results truncated/);
    assert.doesNotMatch(textOf(capped), /"name":"method"/);
    const workspaceSymbols = await call("workspaceSymbol", { Query: "prefix" });
    assert.match(textOf(workspaceSymbols), /"name":"prefix"/);
    const implementation = await call("goToImplementation", position);
    assert.match(textOf(implementation), /shared\.fixture/);
    const hierarchy = await call("prepareCallHierarchy", position);
    assert.match(textOf(hierarchy), /"name":"entry"/);
    assert.doesNotMatch(textOf(hierarchy), /opaque/);
    for (const operation of ["incomingCalls", "outgoingCalls"]) {
      const result = await call(operation, position);
      assert.match(textOf(result), new RegExp(`"name":"${operation}"`));
      assert.match(textOf(result), /"fromRanges"/);
    }

    const wrongRoot = await call("documentSymbol", { WorkspaceRoot: outside });
    assert.equal(wrongRoot.isError, true);
    const terminated = await call("workspaceSymbol", { Query: "fixture-exit" });
    assert.equal(terminated.isError, true);
    const restarted = await call("hover", position);
    assert.match(textOf(restarted), /v1 configured/);
    assert.equal(events().filter(({ event }) => event === "initialize").length, 2);

    await server.close();
    assert.ok(events().some(({ event }) => event === "shutdown"));
    assert.ok(events().some(({ event }) => event === "exit"));
  } finally {
    if (server.child.exitCode === null && server.child.signalCode === null) await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("mcp: list_dir enforces maxOutputChars budget and advances NextOffset", async () => {
  const dir = makeTempDir();
  for (let i = 0; i < 60; i++) {
    fs.writeFileSync(path.join(dir, `entry-${String(i).padStart(2, "0")}-${"x".repeat(30)}.txt`), "a");
  }
  const server = startServer({ args: ["--root", dir, "--max-output", "1000", "--no-login-shell-env"] });
  try {
    await server.initialize();
    const first = textOf(await server.callTool("list_dir", { DirectoryPath: dir }));
    const nextMatch = first.match(/NextOffset=(\d+)/);
    assert.ok(nextMatch, `expected NextOffset in: ${first}`);
    const nextOffset = Number(nextMatch[1]);
    assert.ok(nextOffset > 1 && nextOffset < 60, `unexpected NextOffset=${nextOffset}`);
    const second = textOf(await server.callTool("list_dir", { DirectoryPath: dir, Offset: nextOffset }));
    assert.match(second, new RegExp(`showing ${nextOffset}-`));
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mcp: project_bootstrap returns tree, git status, manifest and AGENTS.md in one call", async () => {
  const dir = makeTempDir();
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "node_modules", "ignored-pkg"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const x = 1;\n");
  fs.writeFileSync(path.join(dir, "node_modules", "ignored-pkg", "index.js"), "");
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "demo-app", version: "0.1.0", scripts: { test: "node --test", build: "tsc" } })
  );
  fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/\n");
  fs.writeFileSync(path.join(dir, "AGENTS.md"), "# Agent Rules\nAlways run npm test before finishing.\n");
  spawnSync("git", ["init"], { cwd: dir });
  spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  spawnSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  spawnSync("git", ["add", ".gitignore", "package.json", "AGENTS.md"], { cwd: dir });
  spawnSync("git", ["commit", "-m", "chore: initial commit"], { cwd: dir });

  const server = startServer({ args: ["--root", dir, "--no-login-shell-env"] });
  try {
    await server.initialize();
    const res = await server.callTool("project_bootstrap", { DirectoryPath: dir });
    assert.equal(res.isError, undefined, textOf(res));
    const out = textOf(res);
    assert.match(out, /## Git/);
    assert.match(out, /chore: initial commit/);
    assert.match(out, /## Tree/);
    assert.match(out, /src\//);
    assert.match(out, /app\.ts/);
    assert.doesNotMatch(out, /node_modules/);
    assert.match(out, /## Manifests/);
    assert.match(out, /demo-app@0\.1\.0/);
    assert.match(out, /test: node --test/);
    assert.match(out, /## Instructions/);
    assert.match(out, /Always run npm test before finishing\./);
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mcp: lsp diagnostics and inline edit diagnostics report errors from active sessions", async () => {
  const dir = makeTempDir();
  const workspace = path.join(dir, "proj");
  const trace = path.join(dir, "lsp-diag-events.jsonl");
  fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
  fs.writeFileSync(path.join(workspace, "fixture.project"), "");
  const filePath = path.join(workspace, "src", "app.fixture");
  fs.writeFileSync(filePath, "const ok = 1;\n");
  const fixture = JSON.stringify({
    fixture: {
      command: [process.execPath, path.join(__dirname, "fixtures", "lsp-server.mjs")],
      extensions: [".fixture"],
      rootMarkers: ["fixture.project"],
      languageId: "fixture",
      initialization: { trace, sharedUri: pathToFileURL(filePath).href, deniedUri: "", outsideUri: "" },
    },
  });

  const server = startServer({
    args: ["--root", dir, "--no-login-shell-env"],
    env: { LOCAL_CODE_MCP_LSP_SERVERS: fixture },
  });
  try {
    await server.initialize();
    const clean = await server.callTool("lsp", { Operation: "diagnostics", FilePath: filePath });
    assert.equal(clean.isError, undefined, textOf(clean));
    assert.match(textOf(clean), /No diagnostics\./);

    const edited = await server.callTool("replace_file_content", {
      TargetFile: filePath,
      TargetContent: "const ok = 1;",
      ReplacementContent: "const bad = DIAG_ERROR;",
    });
    assert.equal(edited.isError, undefined, textOf(edited));
    assert.match(textOf(edited), /LSP diagnostics \(1\):/);
    assert.match(textOf(edited), /Fixture diagnostic error/);

    const explicit = await server.callTool("lsp", { Operation: "diagnostics", FilePath: filePath });
    assert.equal(explicit.isError, undefined, textOf(explicit));
    assert.match(textOf(explicit), /\[error\] Fixture diagnostic error \(fixture-lsp E001\)/);

    const staleSafe = await server.callTool("replace_file_content", {
      TargetFile: filePath,
      TargetContent: "const bad = DIAG_ERROR;",
      ReplacementContent: "const ok2 = 2; // STALE_VERSION_FIRST",
    });
    assert.equal(staleSafe.isError, undefined, textOf(staleSafe));
    assert.doesNotMatch(textOf(staleSafe), /Stale diagnostic/);
    assert.doesNotMatch(textOf(staleSafe), /LSP diagnostics/);

    const written = await server.callTool("write_to_file", {
      TargetFile: filePath,
      Content: Array.from({ length: 17 }, (_, i) => `const e${i} = DIAG_ERROR;`).join("\n") + "\n",
      Overwrite: true,
    });
    assert.equal(written.isError, undefined, textOf(written));
    assert.match(textOf(written), /LSP diagnostics \(17\):/);
    assert.match(textOf(written), /2 more diagnostic\(s\)/);
  } finally {
    if (server.child.exitCode === null && server.child.signalCode === null) await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mcp: project_bootstrap blocks symlink escapes, hides denied git status entries, and parses large package.json", async () => {
  const outer = makeTempDir();
  const repo = path.join(outer, "repo");
  fs.mkdirSync(repo, { recursive: true });
  const secretPath = path.join(outer, "outside-secret.txt");
  fs.writeFileSync(secretPath, "TOP_SECRET_OUTSIDE_ROOT\n");
  fs.symlinkSync(secretPath, path.join(repo, "AGENTS.md"));
  fs.writeFileSync(path.join(repo, ".env"), "API_KEY=secret\n");
  fs.writeFileSync(
    path.join(repo, "package.json"),
    JSON.stringify({
      name: "large-pkg",
      version: "2.0.0",
      scripts: { test: "node --test" },
      description: "x".repeat(70_000),
    })
  );
  spawnSync("git", ["init"], { cwd: repo });

  const server = startServer({
    args: ["--root", repo, "--deny", "**/.env", "--no-login-shell-env"],
  });
  try {
    await server.initialize();
    const res = await server.callTool("project_bootstrap", { DirectoryPath: repo });
    assert.equal(res.isError, undefined, textOf(res));
    const out = textOf(res);
    assert.doesNotMatch(out, /TOP_SECRET_OUTSIDE_ROOT/);
    assert.doesNotMatch(out, /\.env/);
    assert.match(out, /large-pkg@2\.0\.0/);
    assert.match(out, /test: node --test/);
  } finally {
    await server.close();
    fs.rmSync(outer, { recursive: true, force: true });
  }
});
