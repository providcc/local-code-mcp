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
The command runs in the background shell and is captured. It waits WaitMsBeforeAsync (max 10000)
for completion:
- if it finishes in time, the output and exit code are returned;
- otherwise a command_id is returned: poll with command_status, write stdin with
  send_command_input, terminate with send_command_input Terminate=true, list/cancel with manage_task.
Set TimeoutMs to enforce a hard timeout (the process group is killed).
Args: CommandLine, Cwd?, WaitMsBeforeAsync?, Env?, TimeoutMs?, intent?. Auto-approved.`,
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
    RequiresNetworkAccess: z
      .boolean()
      .optional()
      .describe("Accepted for compatibility with client:run_command. Network is unrestricted here, so it has no effect."),
    intent: z
      .string()
      .optional()
      .describe("Short sentence (user's language) describing what this command is for. Shown in task listings."),
    Env: z.record(z.string(), z.string()).optional().describe("Extra environment variables for this command."),
    TimeoutMs: z
      .number()
      .int()
      .min(100)
      .optional()
      .describe("Hard timeout in milliseconds. When exceeded the whole process group is killed. No timeout by default."),
  },
  isReadOnly: false,
  isDestructive: false,
  isIdempotent: false,
  openWorld: true,
  async call({ CommandLine, Cwd, WaitMsBeforeAsync, intent, Env, TimeoutMs }, ctx) {
    const timeoutMs =
      TimeoutMs !== undefined ? Math.min(Math.max(TimeoutMs, 100), ctx.config.bashMaxTimeoutMs) : undefined;
    const home = realHomeDir();
    const defaultCwd = ctx.policy.isAllowedPath(home) ? home : ctx.config.baseDir;
    const record = ctx.tasks.start(CommandLine, {
      cwd: Cwd ?? defaultCwd,
      ...(intent ? { description: intent } : {}),
      ...(Env ? { env: Env } : {}),
      ...(timeoutMs ? { timeoutMs } : {}),
    });

    const waitMs = Math.min(Math.max(WaitMsBeforeAsync ?? 10_000, 0), 10_000);
    await ctx.tasks.waitForExit(record.id, waitMs);
    const read = ctx.tasks.readIncremental(record.id, ctx.config.maxOutputChars);

    if (read.status === "running") {
      return textResult(
        [
          formatTaskRead(read, { heading: "status: background" }),
          "",
          `The command is still running. Use command_status with CommandId "${record.id}" (WaitDurationSeconds up to 45) to poll, send_command_input to write stdin or terminate, manage_task to list/cancel.`,
          `network: unrestricted; requires_network_access has no effect in this server.`,
        ].join("\n")
      );
    }
    return textResult(formatTaskRead(read, { heading: `status: completed` }));
  },
});
