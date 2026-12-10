import { buildTool, errorResult, textResult } from "../../Tool.js";
import { z } from "zod";
import { formatTaskRead } from "../shared/commandFormat.js";

export const SendCommandInputTool = buildTool({
  name: "send_command_input",
  title: "Send command input",
  description: `Sends stdin to a running command (REPLs, interactive prompts) or terminates it. Exactly one of
Input and Terminate must be provided. Waits WaitMs (500-10000) after sending, then returns the new
output and status. Use command_status to check again afterwards.
Args: CommandId, Input? | Terminate?, WaitMs?. Auto-approved.`,
  inputSchema: {
    CommandId: z.string().min(1).describe("The command ID from a previous run_command call."),
    Input: z
      .string()
      .optional()
      .describe("Text to write to stdin. Include literal newline characters if the command needs Enter."),
    Terminate: z.boolean().optional().describe("Set true to terminate the command instead of sending input."),
    WaitMs: z
      .number()
      .int()
      .min(500)
      .max(10_000)
      .optional()
      .describe("Milliseconds to wait for output after sending. Default 1000."),
  },
  isReadOnly: false,
  isDestructive: false,
  isIdempotent: false,
  openWorld: false,
  async call({ CommandId, Input, Terminate, WaitMs }, ctx) {
    const hasInput = Input !== undefined;
    const hasTerminate = Terminate === true;
    if (hasInput === hasTerminate) {
      return errorResult("Exactly one of Input and Terminate must be provided.");
    }

    const waitMs = Math.min(Math.max(WaitMs ?? 1000, 500), 10_000);
    if (hasTerminate) {
      const message = await ctx.tasks.terminate(CommandId);
      await ctx.tasks.waitForExit(CommandId, waitMs);
      const read = ctx.tasks.readIncremental(CommandId, ctx.config.maxOutputChars);
      return textResult(`${message}\n\n${formatTaskRead(read)}`);
    }

    ctx.tasks.sendInput(CommandId, Input!);
    await ctx.tasks.waitForExit(CommandId, waitMs);
    const read = ctx.tasks.readIncremental(CommandId, ctx.config.maxOutputChars);
    return textResult(`Sent ${Input!.length} chars to ${CommandId} stdin.\n\n${formatTaskRead(read)}`);
  },
});
