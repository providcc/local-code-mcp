import { buildTool, errorResult, textResult } from "../../Tool.js";
import { z } from "zod";
import { spawn } from "node:child_process";
import fs from "node:fs";
import {
  buildChildEnv,
  killProcessGroup,
  realHomeDir,
  registerChildGroup,
  StreamCapture,
  unregisterChildGroup,
} from "../../utils/shell.js";
import { truncateMiddle } from "../../utils/text.js";

export const RunPythonTool = buildTool({
  name: "run_python",
  title: "Run Python",
  description: `Runs a Python 3 snippet natively on the user's Mac (outside the sandbox) and returns stdout,
stderr and the exit code. De-sandboxed counterpart of client:run_python: full filesystem and
network access. Stateless: each call starts fresh, cannot read stdin, and the
working directory defaults to the real user home. Print what you need to observe. A non-zero exit
code is a normal result, not a tool failure. Very large streams are returned as head + tail.
Args: Code, Cwd?, TimeoutMs?, Env?.`,
  inputSchema: {
    Code: z.string().min(1).describe("The Python 3 code to execute. Must be complete and self-contained."),
    Cwd: z.string().optional().describe("Absolute working directory. Defaults to the real user home."),
    TimeoutMs: z.number().int().min(100).optional().describe("Timeout in milliseconds; the process is killed when exceeded."),
    Env: z.record(z.string(), z.string()).optional().describe("Extra environment variables."),
  },
  async call({ Code, Cwd, TimeoutMs, Env }, ctx) {
    await ctx.ensureShellEnv();
    const home = realHomeDir();
    const defaultCwd = ctx.policy.isAllowedPath(home) ? home : ctx.config.baseDir;
    const cwd = ctx.policy.resolve(Cwd ?? defaultCwd, { mustExist: true });
    if (!fs.statSync(cwd).isDirectory()) return errorResult(`Cwd is not a directory: ${cwd}`);
    const timeoutMs = Math.min(TimeoutMs ?? ctx.config.bashDefaultTimeoutMs, ctx.config.bashMaxTimeoutMs);

    return await new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      const startedAt = Date.now();
      const stdout = new StreamCapture(200_000, 100_000);
      const stderr = new StreamCapture(200_000, 100_000);
      const child = spawn(ctx.config.pythonPath, ["-u", "-"], {
        cwd,
        env: buildChildEnv(Env),
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });

      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unregisterChildGroup(child.pid);
        fn();
      };

      const timer = setTimeout(() => {
        timedOut = true;
        void killProcessGroup(child.pid ?? 0, 1000);
      }, timeoutMs);

      child.on("error", (err) => {
        finish(() =>
          resolve(
            errorResult(
              `Failed to start Python ("${ctx.config.pythonPath}"): ${err.message}. Install python3 or pass --python <path>.`
            )
          )
        );
      });
      child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
      child.on("close", (code, signal) => {
        stdout.end();
        stderr.end();
        finish(() => {
          const duration = ((Date.now() - startedAt) / 1000).toFixed(1);
          let out = stdout.text("stdout");
          let err = stderr.text("stderr");
          // Keep head + tail of each stream within the model-facing output budget.
          const budget = Math.max(1000, ctx.config.maxOutputChars - 200);
          if (out.length + err.length > budget) {
            if (out.length > 0 && err.length > 0) {
              const share = Math.floor((budget * out.length) / (out.length + err.length));
              out = truncateMiddle(out, Math.max(200, share), "stdout");
              err = truncateMiddle(err, Math.max(200, budget - share), "stderr");
            } else if (out.length > 0) {
              out = truncateMiddle(out, budget, "stdout");
            } else {
              err = truncateMiddle(err, budget, "stderr");
            }
          }
          resolve(
            textResult(
              [
                `exit_code: ${code ?? "-"}${signal ? ` (signal ${signal})` : ""}  duration: ${duration}s${timedOut ? "  [timeout reached]" : ""}`,
                "",
                "stdout:",
                out || "(empty)",
                "",
                "stderr:",
                err || "(empty)",
              ].join("\n")
            )
          );
        });
      });

      registerChildGroup(child.pid);
      child.stdin?.on("error", () => {
        // Ignore EPIPE when the snippet exits without reading stdin.
      });
      child.stdin?.end(Code);
    });
  },
});
