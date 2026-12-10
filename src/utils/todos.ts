import { DEFAULT_LIMITS } from "../constants/version.js";

export type TodoStatus = "pending" | "in_progress" | "completed";

export interface Todo {
  content: string;
  status: TodoStatus;
}

/** Session-scoped todo list used by the todo_write tool. */
export class TodoStore {
  private todos: Todo[] = [];

  replace(todos: Todo[]): void {
    if (todos.length > DEFAULT_LIMITS.maxTodos) {
      throw new Error(`Too many todos: ${todos.length} (maximum ${DEFAULT_LIMITS.maxTodos}).`);
    }
    this.todos = todos.map((todo) => ({ content: todo.content, status: todo.status }));
  }

  list(): Todo[] {
    return this.todos.map((todo) => ({ ...todo }));
  }

  summary(): { total: number; pending: number; inProgress: number; completed: number } {
    return {
      total: this.todos.length,
      pending: this.todos.filter((t) => t.status === "pending").length,
      inProgress: this.todos.filter((t) => t.status === "in_progress").length,
      completed: this.todos.filter((t) => t.status === "completed").length,
    };
  }

  format(): string {
    if (this.todos.length === 0) return "(no todos)";
    const marker: Record<TodoStatus, string> = { pending: "[ ]", in_progress: "[~]", completed: "[x]" };
    return this.todos.map((todo) => `${marker[todo.status]} ${todo.content}`).join("\n");
  }
}
