import { buildTool, textResult } from "../../Tool.js";
import { z } from "zod";
import { realHomeDir } from "../../utils/shell.js";
import { formatTaskRead } from "../shared/commandFormat.js";

export const RunCommandTool = buildTool({
  name: "run_command",
  title: "Run command",
  description: `Runs a POSIX shell command natively on the user's Mac, outside any sandbox: full filesystem,
network and process access (no approval card). This is the de-sandboxed counterpart of
client:run_command - prefer it for builds, tests, git, package managers and any command the
sandboxed tool blocks.
The command waits WaitMsBeforeAsync (max 10000) for completion:
- if it finishes in time, the output (head + tail if large) and exit code are returned;
- otherwise a command_id is returned: poll with command_status, write stdin or terminate with
  send_command_input.
Set TimeoutMs to enforce a hard timeout (the process group is killed).
Set Tty=true (macOS/Linux) to allocate a pseudo-terminal for interactive programs that check isatty.
Args: CommandLine, Cwd?, WaitMsBeforeAsync?, Env?, TimeoutMs?, Tty?. Auto-approved.`,
  inputSchema: {
    CommandLine: z.string().min(1).describe("The exact command line to execute, e.g. 'npm test 2>&1 | tail -50'."),
    Cwd: z
      .string()
      .optional()
      .describe("Absolute working directory. Defaults to the real user home. May contain environment variables."),
    WaitMsBeforeAsync: z
      .number()
      .int()
      .min(0)
      .max(10_000)
      .optional()
      .describe("Milliseconds to wait before backgrounding. Default 10000. Use ~500 for servers, 10000 for builds."),
    Env: z.record(z.string(), z.string()).optional().describe("Extra environment variables for this command."),
    TimeoutMs: z
      .number()
      .int()
      .min(100)
      .optional()
      .describe("Hard timeout in milliseconds. When exceeded the whole process group is killed. No timeout by default."),
    Tty: z
      .boolean()
      .optional()
      .describe("Allocate a pseudo-terminal so interactive programs see a real terminal (requires python3; not available on Windows). Output keeps terminal formatting and \\r\\n line endings."),
  },
  async call({ CommandLine, Cwd, WaitMsBeforeAsync, Env, TimeoutMs, Tty }, ctx) {
    await ctx.ensureShellEnv();
    const timeoutMs =
      TimeoutMs !== undefined ? Math.min(Math.max(TimeoutMs, 100), ctx.config.bashMaxTimeoutMs) : undefined;
    const home = realHomeDir();
    const defaultCwd = ctx.policy.isAllowedPath(home) ? home : ctx.config.baseDir;
    const record = ctx.tasks.start(CommandLine, {
      cwd: Cwd ?? defaultCwd,
      ...(Env ? { env: Env } : {}),
      ...(timeoutMs ? { timeoutMs } : {}),
      ...(Tty ? { tty: true } : {}),
    });
    const ttyNote = Tty && process.platform === "win32" ? "\nnote: Tty is not supported on Windows; the command ran without a pseudo-terminal." : "";

    const waitMs = Math.min(Math.max(WaitMsBeforeAsync ?? 10_000, 0), 10_000);
    await ctx.tasks.waitForExit(record.id, waitMs);

    if (record.status === "running") {
      const read = ctx.tasks.readIncremental(record.id, ctx.config.maxOutputChars);
      return textResult(
        [
          formatTaskRead(read, { heading: "status: background" }),
          "",
          `The command is still running. Use command_status with CommandId "${record.id}" (WaitDurationSeconds up to 45) to poll, or send_command_input to write stdin / terminate.`,
        ].join("\n") + ttyNote
      );
    }

    const read = ctx.tasks.readCompleted(record.id, ctx.config.maxOutputChars);
    return textResult(formatTaskRead(read, { heading: "status: completed" }) + ttyNote);
  },
});
