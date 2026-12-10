import assert from "node:assert/strict";
import dns from "node:dns/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { expandPathVariables, PathPolicy } from "../dist/utils/pathPolicy.js";
import { globToRegExp, matchGlob, hasLiteralContent } from "../dist/utils/glob.js";
import { applyEdit, EditError, detectEol, lineNumberAt, lineStartOffsets, normalizeForMatch } from "../dist/tools/shared/editUtils.js";
import { clipLines, htmlToText } from "../dist/utils/text.js";
import { StreamCapture, augmentPath, buildChildEnv, captureLoginShellEnvAsync, loginShellProbeEnv, parseEnvBlock, realHomeDir, setLoginShellEnv } from "../dist/utils/shell.js";
import { decodeEntities, htmlToMarkdown, truncateMiddle } from "../dist/utils/text.js";
import { isPrivateAddress, lookupPublicAddress } from "../dist/utils/net.js";
import { formatBytes, countLines, looksBinary, decodeText } from "../dist/utils/file.js";
import { parseConfig, ALL_TOOLS } from "../dist/context/config.js";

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

test("unit: edit matching tolerates look-alikes, trailing whitespace and mixed line endings", () => {
  const spaced = applyEdit("alpha\n  beta   \n", { targetContent: "  beta", replacementContent: "  BETA" }, "f");
  assert.equal(spaced.text, "alpha\n  BETA   \n", "trailing whitespace should not block a line match");

  const nbsp = applyEdit("a\u00a0b\n", { targetContent: "a b", replacementContent: "A B" }, "f");
  assert.equal(nbsp.text, "A B\n", "non-breaking spaces normalize to a plain space");

  const dashed = applyEdit("x\u2014y\n", { targetContent: "x-y", replacementContent: "X-Y" }, "f");
  assert.equal(dashed.text, "X-Y\n", "typographic dashes normalize to a hyphen");

  assert.throws(
    () => applyEdit("same\n", { targetContent: "same", replacementContent: "same" }, "f"),
    /identical/
  );

  assert.throws(
    () => applyEdit("a\nb\nc\n", { startLine: 1, endLine: 1, targetContent: "c", replacementContent: "C" }, "f"),
    /appears at line\(s\) 3/
  );

  assert.throws(
    () => applyEdit("alpha\nconst value = 1;\n", { targetContent: "const  value = 1;", replacementContent: "x" }, "f"),
    /closest lines in the file:\n2\u2192const value = 1;/
  );

  const applied = "const answer = compute(42);\n";
  assert.throws(
    () => applyEdit(applied, { targetContent: "const answer = compute(41);", replacementContent: "const answer = compute(42);" }, "f"),
    /already appears in the file/
  );

  const endings = applyEdit("a\r\nb\r\n", { targetContent: "a\r\n", replacementContent: "a\n" }, "f");
  assert.equal(endings.text, "a\nb\r\n", "an edit that only changes line endings applies to the exact bytes");

  const mixed = applyEdit("one\nTWO\r\nthree\n", {
    startLine: 2,
    endLine: 2,
    targetContent: "TWO",
    replacementContent: "X\nY",
  }, "f");
  assert.equal(mixed.text, "one\nX\r\nY\r\nthree\n", "replacement newlines follow the matched region");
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
  const plain = htmlToText("<p>Hello <b>world</b></p><script>bad()</script><ul><li>One</li><li>Two</li></ul>");
  assert.match(plain, /^Hello world/m);
  assert.match(plain, /- One/);
  assert.doesNotMatch(plain, /bad\(\)|<p>/);
  assert.deepEqual(clipLines("aa\nbb\ncc", 5), { text: "aa\nbb", truncated: true });
  assert.deepEqual(clipLines("short", 10), { text: "short", truncated: false });

  const env = buildChildEnv();
  assert.equal(env.HOME, realHomeDir());
});

test("unit: login shell environment is merged into child env", () => {
  assert.deepEqual(parseEnvBlock("A=1\0B=x=y\0\0EMPTY=\0"), { A: "1", B: "x=y", EMPTY: "" });

  const home = realHomeDir();
  const probeEnv = loginShellProbeEnv({
    HOME: "/tmp/definitely-not-the-real-home",
    ZDOTDIR: "/tmp/definitely-not-the-real-home/.config/zsh",
    PATH: "/bin",
  });
  assert.equal(probeEnv.HOME, home, "probe must read the real user dotfiles");
  assert.equal(probeEnv.ZDOTDIR, undefined, "a ZDOTDIR outside the real home is dropped");

  const customZdot = path.join(home, ".config", "zsh");
  assert.equal(loginShellProbeEnv({ ZDOTDIR: customZdot }).ZDOTDIR, customZdot);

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

test("unit: config defaults are permissive", () => {
  const config = parseConfig([], {});
  assert.deepEqual(config.roots, ["/"]);
  assert.equal(config.baseDir, realHomeDir());
  assert.equal(config.loginShellEnv, true);
  assert.equal(config.readOnly, false);
  assert.equal(config.autoApprove, false);
  assert.equal(parseConfig(["--auto-approve"], {}).autoApprove, true);
  assert.equal(parseConfig(["--auto-approve=false"], { LOCAL_CODE_MCP_AUTO_APPROVE: "true" }).autoApprove, false);
  assert.deepEqual(config.denyGlobs, []);
  assert.equal(config.disabledTools.size, 0);
  assert.equal(ALL_TOOLS.length, 15);
  assert.ok(config.lspServers.some(({ id }) => id === "typescript"));

  const strict = parseConfig(["--read-only", "--no-shell", "--no-network", "--deny", "**/.ssh/**"], {});
  assert.ok(strict.disabledTools.has("write_to_file"));
  assert.ok(strict.disabledTools.has("run_command"));
  assert.ok(strict.disabledTools.has("run_python"));
  assert.ok(strict.disabledTools.has("web_fetch"));
  assert.ok(strict.disabledTools.has("lsp"));
  assert.ok(parseConfig(["--no-shell"], {}).disabledTools.has("lsp"));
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

test("unit: expandPathVariables uses loginShellEnv, editUtils omits phantom trailing line, and async shell probe resolves", async () => {
  setLoginShellEnv({ LCM_WORKSPACE: "/tmp/lcm-work" });
  try {
    assert.equal(expandPathVariables("$LCM_WORKSPACE/src"), "/tmp/lcm-work/src");
  } finally {
    setLoginShellEnv(undefined);
  }

  const edit = applyEdit("one\ntwo\n", { targetContent: "two", replacementContent: "TWO" }, "f");
  assert.doesNotMatch(edit.result.snippet, /\b3\u2192/);

  if (process.platform !== "win32") {
    const status = await captureLoginShellEnvAsync("/bin/sh", 3000);
    assert.equal(status.attempted, true);
  }
});

test("unit: apply_patch parses Codex and unified formats and applies hunks", async () => {
  const { parsePatch, applyHunksToText, PatchParseError } = await import("../dist/tools/ApplyPatchTool/patch.js");

  const codex = `*** Begin Patch
*** Update File: a.txt
@@ section
 line1
-line2
+LINE2
 line3
*** Add File: b.txt
+hello
+world
*** End Patch`;
  const codexChanges = parsePatch(codex);
  assert.equal(codexChanges.length, 2);
  assert.equal(codexChanges[0].kind, "update");
  assert.equal(codexChanges[0].path, "a.txt");
  assert.equal(codexChanges[1].kind, "add");
  assert.deepEqual(codexChanges[1].addLines, ["hello", "world"]);

  const applied = applyHunksToText("line1\nline2\nline3\n", codexChanges[0].hunks, "a.txt");
  assert.equal(applied.text, "line1\nLINE2\nline3\n");
  assert.equal(applied.added, 1);
  assert.equal(applied.removed, 1);

  const crlf = applyHunksToText("a\r\nold\r\nb\r\n", [{ oldLines: ["old"], newLines: ["new"] }], "f");
  assert.equal(crlf.text, "a\r\nnew\r\nb\r\n", "CRLF line endings are preserved");

  const fuzzy = applyHunksToText("alpha\n   beta   \ngamma\n", [{ oldLines: ["beta"], newLines: ["BETA"] }], "f");
  assert.equal(fuzzy.text, "alpha\nBETA\ngamma\n");
  assert.equal(fuzzy.fuzzyHunks, 1);

  const lookalike = applyHunksToText("a\n\u201cquoted\u201d\n", [{ oldLines: ['"quoted"'], newLines: ["done"] }], "f");
  assert.equal(lookalike.text, "a\ndone\n");
  assert.equal(lookalike.fuzzyHunks, 1);

  assert.throws(
    () => applyHunksToText("alpha\n", [{ oldLines: ["missing"], newLines: ["x"] }], "f"),
    /Hunk 1 failed/
  );

  const diff = `diff --git a/x.txt b/x.txt
--- a/x.txt
+++ b/x.txt
@@ -2,3 +2,3 @@
 keep
-old
+new
 keep2
--- /dev/null
+++ b/added.txt
@@ -0,0 +1,2 @@
+one
+two
--- a/gone.txt
+++ /dev/null
@@ -1,2 +0,0 @@
-bye
-bye2
`;
  const unified = parsePatch(diff);
  assert.deepEqual(
    unified.map((change) => [change.kind, change.path]),
    [
      ["update", "x.txt"],
      ["add", "added.txt"],
      ["delete", "gone.txt"],
    ]
  );
  assert.deepEqual(unified[1].addLines, ["one", "two"], "unified diff add must populate addLines");
  const xApplied = applyHunksToText("l1\nkeep\nold\nkeep2\n", unified[0].hunks, "x.txt");
  assert.equal(xApplied.text, "l1\nkeep\nnew\nkeep2\n");

  const renameDiff = `diff --git a/old.txt b/new.txt
similarity index 100%
rename from old.txt
rename to new.txt
`;
  const renamed = parsePatch(renameDiff);
  assert.equal(renamed.length, 1);
  assert.equal(renamed[0].path, "old.txt");
  assert.equal(renamed[0].moveTo, "new.txt");

  const renameWithHunk = `--- a/from.txt
+++ b/to.txt
@@ -1,1 +1,1 @@
-a
+b
`;
  const renamedHunk = parsePatch(renameWithHunk);
  assert.equal(renamedHunk[0].path, "from.txt");
  assert.equal(renamedHunk[0].moveTo, "to.txt");

  assert.throws(() => parsePatch("not a patch"), PatchParseError);
  assert.throws(() => parsePatch("*** Begin Patch\n*** Update File: a\n+orphan\n*** End Patch"), PatchParseError);
});

test("unit: unified diffs validate ranges and preserve EOF semantics", async () => {
  const { parsePatch, applyHunksToText } = await import("../dist/tools/ApplyPatchTool/patch.js");
  const apply = (original, hunk) => {
    const [{ hunks }] = parsePatch(`--- a/notes.txt\n+++ b/notes.txt\n${hunk}`);
    return applyHunksToText(original, hunks, "notes.txt").text;
  };
  assert.equal(apply("a\nb\nc\n", "@@ -2,0 +3 @@\n+new\n"), "a\nb\nnew\nc\n");
  assert.equal(apply("-- old title\n", "@@ -1 +1 @@\n--- old title\n+++ new title\n"), "++ new title\n");
  assert.equal(apply("a\n", "@@ -1 +1 @@\n-a\n+A\n\\ No newline at end of file\n"), "A");
  assert.equal(apply("a", "@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+A\n"), "A\n");
  assert.throws(() => apply("a\nb\n", "@@ -1,2 +1,2 @@\n-a\n+A"), /Incomplete hunk/);
  assert.throws(() => apply("b\na\n", "@@ -1 +1 @@\n-a\n+A\n"), /context not found/);
  assert.throws(() => apply("a\n", "@@ -1 +2 @@\n-a\n+A\n"), /disagree on line positions/);
});

test("unit: a commit error rolls back updates, adds and removals", async (t) => {
  const { planDirectories, commitChanges } = await import("../dist/tools/ApplyPatchTool/commit.js");
  const dir = tmpDir();
  try {
    const updated = path.join(dir, "update.txt");
    const added = path.join(dir, "new-folder", "new.txt");
    const deleted = path.join(dir, "delete.txt");
    const failed = path.join(dir, "fail.txt");
    fs.writeFileSync(updated, "before");
    fs.writeFileSync(deleted, "restore");
    fs.writeFileSync(failed, "original");
    const changes = [
      { path: updated, before: fs.statSync(updated), after: Buffer.from("after") },
      { path: added, after: Buffer.from("new") },
      { path: deleted, before: fs.statSync(deleted) },
      { path: failed, before: fs.statSync(failed), after: Buffer.from("unwritten") },
    ];
    const rename = fs.renameSync;
    const patched = t.mock.method(fs, "renameSync", (source, target) => {
      if (target === failed) throw new Error("injected write failure");
      rename(source, target);
    });
    try {
      assert.throws(() => commitChanges(changes, planDirectories(changes)), /injected write failure\nNo file changes were kept/);
    } finally {
      patched.mock.restore();
    }
    assert.deepEqual(fs.readdirSync(dir).sort(), ["delete.txt", "fail.txt", "update.txt"]);
    assert.equal(fs.readFileSync(updated, "utf8"), "before");
    assert.equal(fs.readFileSync(deleted, "utf8"), "restore");
    assert.equal(fs.readFileSync(failed, "utf8"), "original");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("unit: the public socket lookup uses only validated DNS answers", async (t) => {
  assert.equal(isPrivateAddress("::ffff:7f00:1"), true);
  assert.equal(isPrivateAddress("fd-documentation.example"), false);
  assert.equal(isPrivateAddress("localhost."), true);
  const lookup = t.mock.method(dns, "lookup", async () => [{ address: "93.184.216.34", family: 4 }]);
  const resolve = (options) => new Promise((finish, reject) => {
    lookupPublicAddress("docs.example", options, (err, addresses) => err ? reject(err) : finish(addresses));
  });
  assert.deepEqual(await resolve({ all: true }), [{ address: "93.184.216.34", family: 4 }]);
  assert.equal(lookup.mock.callCount(), 1);
  lookup.mock.mockImplementation(async () => [{ address: "127.0.0.1", family: 4 }]);
  await assert.rejects(resolve({ family: 4 }), /private address/);
});

test("unit: runJsFallback matches basename globs in nested dirs and reports invalid regex", async () => {
  const { runJsFallback } = await import("../dist/utils/grep.js");
  const dir = tmpDir();
  try {
    fs.mkdirSync(path.join(dir, "project-a", "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "project-a", "src", "main.ts"), "export const needle = 42;\n");
    fs.writeFileSync(path.join(dir, "project-a", "src", "bundle.min.ts"), "export const needle = 99;\n");
    fs.writeFileSync(path.join(dir, "project-a", "src", ".hidden.ts"), "export const needle = 7;\n");

    const res = runJsFallback({
      root: dir,
      query: "export const \\w+ = \\d+",
      isRegex: true,
      caseInsensitive: true,
      include: "*.ts",
      exclude: "*.min.ts",
      maxResults: 10,
      contextLines: 0,
    });
    assert.equal(res.engine, "js");
    assert.match(res.output, /main\.ts:1:/);
    assert.doesNotMatch(res.output, /bundle\.min\.ts|\.hidden\.ts/);

    const hidden = runJsFallback({
      root: dir,
      query: "needle",
      isRegex: false,
      caseInsensitive: true,
      includeHidden: true,
      maxResults: 10,
      contextLines: 0,
    });
    assert.match(hidden.output, /\.hidden\.ts/);

    const policy = new PathPolicy([dir], { denyGlobs: ["project-a/src/bundle.min.ts"] });
    fs.symlinkSync(path.join(dir, "project-a", "src", "bundle.min.ts"), path.join(dir, "linked.ts"));
    const allowed = runJsFallback({
      root: dir, query: "needle", isRegex: false, caseInsensitive: false, maxResults: 10, contextLines: 0,
      isPathAllowed: (file) => policy.isSearchPathAllowed(file),
    });
    assert.match(allowed.output, /main\.ts/);
    assert.doesNotMatch(allowed.output, /bundle\.min\.ts|linked\.ts/);

    const bad = runJsFallback({
      root: dir,
      query: "[unclosed",
      isRegex: true,
      caseInsensitive: true,
      maxResults: 10,
      contextLines: 0,
    });
    assert.equal(bad.note, "regex-error");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("unit: globToRegExp tolerates unbalanced braces/brackets and applyEdit excludes phantom trailing line", () => {
  assert.equal(matchGlob("foo{bar.txt", "foo{bar.*"), true);
  assert.equal(matchGlob("foo}bar.txt", "foo}bar.*"), true);
  assert.equal(matchGlob("a[].txt", "a[].txt"), true);
  assert.equal(matchGlob("a[b.txt", "a[b.txt"), true);

  const edit = applyEdit("one\ntwo\n", { targetContent: "two", replacementContent: "TWO" }, "f");
  assert.equal(edit.result.rangeEndLine, 2);
  assert.throws(
    () => applyEdit("one\ntwo\n", { startLine: 1, endLine: 3, targetContent: "two", replacementContent: "TWO" }, "f"),
    /EndLine 3 is out of range \(file has 2 lines\)/
  );
});
