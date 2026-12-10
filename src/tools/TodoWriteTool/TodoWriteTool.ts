import { buildTool, textResult } from "../../Tool.js";
import { z } from "zod";
import { DEFAULT_LIMITS } from "../../constants/version.js";

const TodoSchema = z.object({
  Content: z.string().min(1).describe("The task description."),
  Status: z.enum(["pending", "in_progress", "completed"]).describe("Current status of the task."),
});

export const TodoWriteTool = buildTool({
  name: "todo_write",
  title: "Write todos",
  description: `Creates or updates the session task list. Send the COMPLETE list every time (it replaces the
previous one). Use it to plan multi-step work in Task mode, keep exactly one item in_progress,
and mark items completed as you finish them. The list is also exposed in the status resource.
Args: Todos=[{Content, Status: "pending"|"in_progress"|"completed"}]. De-sandboxed and auto-approved.`,
  inputSchema: {
    Todos: z.array(TodoSchema).max(DEFAULT_LIMITS.maxTodos).describe("The complete todo list, in order."),
  },
  isReadOnly: true,
  isDestructive: false,
  isIdempotent: true,
  openWorld: false,
  async call({ Todos }, ctx) {
    ctx.todos.replace(Todos.map((todo) => ({ content: todo.Content, status: todo.Status })));
    const summary = ctx.todos.summary();
    return textResult(
      `Todos updated: ${summary.total} total, ${summary.inProgress} in progress, ${summary.completed} completed, ${summary.pending} pending.\n\n${ctx.todos.format()}`
    );
  },
});
