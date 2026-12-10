import { buildTool, textResult } from "../../Tool.js";
import { z } from "zod";
import { formatTaskRead } from "../shared/commandFormat.js";

export const CommandStatusTool = buildTool({
  name: "command_status",
  title: "Command status",
  description: `Returns the status and NEW output of a background command started by run_command, and
optionally waits for it to finish (WaitDurationSeconds up to 45). Output is incremental: each call
returns only text produced since the previous call for that command. When the command is done the
exit code is included. Prefer one long wait over tight polling loops.
Args: CommandId, WaitDurationSeconds?, OutputCharacterCount?, Filter?. Auto-approved.`,
  inputSchema: {
    CommandId: z.string().min(1).describe("The command ID returned by a previous run_command call."),
    WaitDurationSeconds: z
      .number()
      .int()
      .min(0)
      .max(45)
      .optional()
      .describe("Seconds to wait for completion before reading status (max 45). 0 checks immediately. Default 0."),
    OutputCharacterCount: z
      .number()
      .int()
      .min(1)
      .max(2_000_000)
      .optional()
      .describe("Maximum characters of output to return. Keep it small unless you expect a lot of output."),
    Filter: z.string().optional().describe("Only return lines containing this text (case-insensitive)."),
  },
  isReadOnly: true,
  isDestructive: false,
  isIdempotent: false,
  openWorld: false,
  async call({ CommandId, WaitDurationSeconds, OutputCharacterCount, Filter }, ctx) {
    await ctx.tasks.waitForExit(CommandId, Math.min(Math.max(WaitDurationSeconds ?? 0, 0), 45) * 1000);
    const read = ctx.tasks.readIncremental(
      CommandId,
      OutputCharacterCount ?? ctx.config.maxOutputChars,
      Filter
    );
    return textResult(formatTaskRead(read));
  },
});
