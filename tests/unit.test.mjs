import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { expandPathVariables, PathPolicy } from "../dist/utils/pathPolicy.js";
import { globToRegExp, matchGlob, hasLiteralContent } from "../dist/utils/glob.js";
import { applyEdit, EditError, detectEol, lineNumberAt, lineStartOffsets, normalizeForMatch } from "../dist/tools/shared/editUtils.js";
import { StreamCapture, augmentPath, buildChildEnv, parseEnvBlock, realHomeDir, setLoginShellEnv } from "../dist/utils/shell.js";
import { decodeEntities, htmlToMarkdown, truncateMiddle } from "../dist/utils/text.js";
import { isPrivateAddress } from "../dist/utils/net.js";
import { formatBytes, countLines, looksBinary, decodeText } from "../dist/utils/file.js";
import { TodoStore } from "../dist/utils/todos.js";
import { parseConfig, ALL_TOOLS } from "../dist/context/config.js";
import { inspectProject } from "../dist/context/projectContext.js";

function tmpDir(prefix = "local-code-mcp-unit-") {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test("unit: glob matching", () => {
  assert.ok(globToRegExp("**/*.{ts,tsx}").test("src/tools/Read.ts"));
  assert.ok(!globToRegExp("**/*.{ts,tsx}").test("src/tools/Read.js"));
  assert.ok(matchGlob("MyProject", "my*", true));
  assert.ok(globToRegExp("src/**/test_*.py").test("src/a/b/test_x.py"));
  assert.ok(globToRegExp("a?c").test("abc"));
  assert.ok(globToRegExp("[abc]d").test("bd"));
  assert.ok(!hasLiteralContent("*"));
  assert.ok(!hasLiteralContent("?*"));
  assert.ok(hasLiteralContent("*.pdf"));
});

test("unit: path expansion and policy", () => {
  const home = realHomeDir();
  assert.equal(expandPathVariables("~"), home);
  assert.equal(expandPathVariables("~/x"), path.join(home, "x"));
  assert.equal(expandPathVariables("$HOME/y"), path.join(home, "y"));
  assert.equal(expandPathVariables("${HOME}/z"), path.join(home, "z"));
  assert.equal(expandPathVariables("$UNKNOWN_VAR/x"), "$UNKNOWN_VAR/x");

  const root = tmpDir();
  const outside = tmpDir("local-code-mcp-out-");
  try {
    fs.writeFileSync(path.join(root, "a.ts"), "1\n");
    fs.writeFileSync(path.join(outside, "secret.txt"), "3\n");
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "escape.txt"));

    const policy = new PathPolicy([root], { denyGlobs: ["**/*.pem"], baseDir: root });
    assert.equal(policy.resolve("a.ts", { mustExist: true }), path.join(root, "a.ts"));
    assert.throws(() => policy.resolve("escape.txt", { mustExist: true }), /outside allowed roots/);
    assert.throws(() => policy.resolve("cert.pem"), /denied location/);
    assert.throws(() => policy.resolve("missing.ts", { mustExist: true }), /does not exist/);

    const full = new PathPolicy(["/"]);
    assert.equal(full.resolve("/etc/hosts", { mustExist: true }), fs.realpathSync("/etc/hosts"));
    assert.equal(full.describe().homeOverridden, process.env.HOME !== home);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("unit: edit utils line ranges, quotes and CRLF", () => {
  const text = "alpha\nbeta\ngamma\ndelta\n";
  const offsets = lineStartOffsets(text);
  assert.equal(lineNumberAt(offsets, 7), 2);

  const first = applyEdit(text, { startLine: 2, endLine: 3, targetContent: "beta\ngamma", replacementContent: "BETA\nGAMMA" }, "f");
  assert.equal(first.text, "alpha\nBETA\nGAMMA\ndelta\n");
  assert.equal(first.result.occurrences, 1);
  assert.equal(first.result.newStartLine, 2);

  assert.throws(
    () => applyEdit("dup\ndup\n", { targetContent: "dup", replacementContent: "x" }, "f"),
    /occurs 2 times/
  );
  const all = applyEdit("dup\ndup\n", { targetContent: "dup", replacementContent: "x", allowMultiple: true }, "f");
  assert.equal(all.text, "x\nx\n");

  const curly = "He said \u201chi\u201d and left.\n";
  const quoteEdit = applyEdit(curly, { targetContent: 'said "hi"', replacementContent: 'said "hello"' }, "f");
  assert.equal(quoteEdit.text, 'He said "hello" and left.\n');

  const crlf = "one\r\ntwo\r\nthree\r\n";
  assert.equal(detectEol(crlf), "\r\n");
  const crlfEdit = applyEdit(crlf, { targetContent: "two\n", replacementContent: "TWO\n" }, "f");
  assert.equal(crlfEdit.text, "one\r\nTWO\r\nthree\r\n");

  const wideText = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`).join("\n") + "\n";
  const wideEdit = applyEdit(wideText, { targetContent: "line-12", replacementContent: "LINE-12a\nLINE-12b" }, "f");
  assert.equal(wideEdit.result.newStartLine, 12);
  assert.equal(wideEdit.result.newEndLine, 13);
  assert.equal(wideEdit.result.lineDelta, 1);
  assert.match(wideEdit.result.snippet, />\s+12\u2192LINE-12a/);
  assert.match(wideEdit.result.snippet, />\s+13\u2192LINE-12b/);

  assert.throws(() => applyEdit(text, { targetContent: "", replacementContent: "x" }, "f"), EditError);
  assert.throws(
    () => applyEdit(text, { startLine: 2, endLine: 2, targetContent: "gamma", replacementContent: "x" }, "f"),
    /not found/
  );
  assert.deepEqual(normalizeForMatch("a\r\nb").normalized, "a\nb");
});

test("unit: stream capture and misc utils", () => {
  const capture = new StreamCapture(10, 10);
  capture.push(Buffer.from("1234567890abcdefghij"));
  capture.end();
  const text = capture.text("out");
  assert.ok(text.startsWith("1234567890"));
  assert.ok(text.includes("truncated"));
  assert.ok(text.endsWith("ghij"));
  assert.equal(capture.total, 20);

  assert.equal(isPrivateAddress("127.0.0.1"), true);
  assert.equal(isPrivateAddress("192.168.1.2"), true);
  assert.equal(isPrivateAddress("100.64.0.1"), true);
  assert.equal(isPrivateAddress("8.8.8.8"), false);
  assert.equal(isPrivateAddress("::1"), true);
  assert.equal(isPrivateAddress("fe90::1"), true);
  assert.equal(isPrivateAddress("localhost"), true);

  const utf16le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("hello", "utf16le")]);
  assert.equal(looksBinary(utf16le), false);
  assert.equal(decodeText(utf16le), "hello");

  assert.equal(formatBytes(2048), "2.0 KB");
  assert.equal(countLines("a\nb\n"), 2);
  assert.equal(truncateMiddle("x".repeat(100), 30).includes("truncated"), true);
  assert.match(htmlToMarkdown("<html><title>T</title><body><h1>Hi</h1><p>Hello <b>world</b></p><a href='/x'>link</a></body></html>", "https://e.com"), /# Hi/);

  const env = buildChildEnv();
  assert.equal(env.HOME, realHomeDir());
});

test("unit: login shell environment is merged into child env", () => {
  assert.deepEqual(parseEnvBlock("A=1\0B=x=y\0\0EMPTY=\0"), { A: "1", B: "x=y", EMPTY: "" });

  setLoginShellEnv({ LCM_TEST_TOKEN: "from-login-shell", PATH: `${process.env.PATH ?? ""}:/lcm-test-bin` });
  try {
    const env = buildChildEnv();
    assert.equal(env.LCM_TEST_TOKEN, "from-login-shell");
    assert.ok(env.PATH.includes("/lcm-test-bin"));
    assert.equal(env.HOME, realHomeDir(), "HOME always points at the real user home");

    const overridden = buildChildEnv({ LCM_TEST_TOKEN: "explicit" });
    assert.equal(overridden.LCM_TEST_TOKEN, "explicit", "per-call env wins over the login shell env");
  } finally {
    setLoginShellEnv(undefined);
  }
  assert.equal(buildChildEnv().LCM_TEST_TOKEN, undefined);
});

test("unit: todo store", () => {
  const store = new TodoStore();
  store.replace([
    { content: "a", status: "pending" },
    { content: "b", status: "in_progress" },
  ]);
  assert.equal(store.summary().inProgress, 1);
  assert.match(store.format(), /\[~\] b/);
  assert.throws(() => store.replace(new Array(201).fill({ content: "x", status: "pending" })), /Too many todos/);
});

test("unit: config defaults are permissive", () => {
  const config = parseConfig([], {});
  assert.deepEqual(config.roots, ["/"]);
  assert.equal(config.autoApprove, true);
  assert.equal(config.loginShellEnv, true);
  assert.equal(config.readOnly, false);
  assert.deepEqual(config.denyGlobs, []);
  assert.equal(config.disabledTools.size, 0);
  assert.equal(ALL_TOOLS.length, 16);

  const strict = parseConfig(["--read-only", "--no-shell", "--no-network", "--deny", "**/.ssh/**"], {});
  assert.ok(strict.disabledTools.has("write_to_file"));
  assert.ok(strict.disabledTools.has("run_command"));
  assert.ok(strict.disabledTools.has("run_python"));
  assert.ok(strict.disabledTools.has("web_fetch"));
  assert.deepEqual(strict.denyGlobs, ["**/.ssh/**"]);

  assert.throws(() => parseConfig(["--bogus"], {}), /Unknown option/);
});

test("unit: augmentPath preserves user PATH precedence and decodeEntities handles out-of-range code points", () => {
  if (process.platform !== "win32") {
    const custom = "/custom/user/bin:/usr/bin:/bin";
    const augmented = augmentPath(custom);
    assert.ok(
      augmented.startsWith("/custom/user/bin:"),
      `expected custom PATH entry to stay first, got: ${augmented}`
    );

    const minimal = "/usr/bin:/bin";
    const minimalAugmented = augmentPath(minimal);
    assert.ok(minimalAugmented.includes("/usr/bin"));
  }

  assert.equal(decodeEntities("&#65;&#x42;&amp;"), "AB&");
  assert.equal(decodeEntities("&#99999999; &#x110000;"), "&#99999999; &#x110000;");
});

test("unit: expandPathVariables uses loginShellEnv, editUtils omits phantom trailing line, and inspectProject supports git worktrees", () => {
  setLoginShellEnv({ LCM_WORKSPACE: "/tmp/lcm-work" });
  try {
    assert.equal(expandPathVariables("$LCM_WORKSPACE/src"), "/tmp/lcm-work/src");
  } finally {
    setLoginShellEnv(undefined);
  }

  const edit = applyEdit("one\ntwo\n", { targetContent: "two", replacementContent: "TWO" }, "f");
  assert.doesNotMatch(edit.result.snippet, /\b3\u2192/);

  const root = tmpDir("local-code-mcp-wt-");
  try {
    const realGitDir = path.join(root, "real-git");
    const worktree = path.join(root, "wt");
    fs.mkdirSync(path.join(realGitDir, "refs", "heads", "feat"), { recursive: true });
    fs.mkdirSync(worktree, { recursive: true });
    fs.writeFileSync(path.join(realGitDir, "HEAD"), "ref: refs/heads/feat/test\n");
    fs.writeFileSync(path.join(realGitDir, "refs", "heads", "feat", "test"), "deadbeef1234\n");
    fs.writeFileSync(path.join(worktree, ".git"), `gitdir: ${realGitDir}\n`);

    const info = inspectProject(worktree);
    assert.equal(info.gitBranch, "feat/test");
    assert.equal(info.gitHead, "deadbeef1234");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
