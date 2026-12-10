import { buildTool, errorResult, textResult } from "../../Tool.js";
import { z } from "zod";
import { formatTaskRead } from "../shared/commandFormat.js";

const ActionEnum = z.enum(["list", "status", "output", "cancel"]);

export const ManageTaskTool = buildTool({
  name: "manage_task",
  title: "Manage tasks",
  description: `Lists, inspects or cancels background commands started by run_command in this session.
- Action "list": all commands with status, pid, exit code and duration.
- Action "status": metadata + recent output for TaskId.
- Action "output": recent output for TaskId, optionally filtered.
- Action "cancel": terminate TaskId's process group.
De-sandboxed and auto-approved. Use command_status instead when you need incremental output or a blocking wait.
Args: Action ("list"|"status"|"output"|"cancel"), TaskId?, MaxChars?, Filter?.`,
  inputSchema: {
    Action: ActionEnum.describe("The action to perform."),
    TaskId: z.string().optional().describe("The command ID (required for status/output/cancel)."),
    MaxChars: z.number().int().min(1).max(2_000_000).optional().describe("Maximum output characters for status/output."),
    Filter: z.string().optional().describe("Only show lines containing this text (case-insensitive)."),
  },
  isReadOnly: false,
  isDestructive: false,
  isIdempotent: false,
  openWorld: false,
  async call({ Action, TaskId, MaxChars, Filter }, ctx) {
    if (Action === "list") return textResult(ctx.tasks.formatList());

    if (!TaskId) return errorResult(`TaskId is required for action "${Action}".`);
    if (Action === "cancel") return textResult(await ctx.tasks.terminate(TaskId));

    const record = ctx.tasks.get(TaskId);
    if (!record) return errorResult(`Unknown command_id: ${TaskId}. Use manage_task action="list" to see commands.`);
    const read = ctx.tasks.tail(TaskId, MaxChars ?? ctx.config.maxOutputChars, Filter);
    return textResult(formatTaskRead(read));
  },
});
