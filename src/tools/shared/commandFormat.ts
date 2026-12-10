import type { TaskReadResult } from "../../tasks/TaskManager.js";

export function formatTaskRead(result: TaskReadResult, options: { heading?: string } = {}): string {
  const status = result.status === "exited" ? "completed" : result.status;
  const header = [
    `command_id: ${result.id}`,
    options.heading ?? `status: ${status}`,
    `exit_code: ${result.exitCode ?? "-"}`,
    ...(result.signal ? [`signal: ${result.signal}`] : []),
    `duration: ${(result.durationMs / 1000).toFixed(1)}s`,
    `pid: ${result.pid}`,
    `cwd: ${result.cwd}`,
  ].join("\n");

  const notes: string[] = [];
  if (result.truncated) {
    notes.push(
      result.remainingChars > 0
        ? "[output truncated - call command_status again for the rest]"
        : "[output truncated - head + tail shown]"
    );
  } else if (result.status === "running" && result.remainingChars > 0) {
    notes.push(`[${result.remainingChars} more chars available - call command_status again]`);
  }
  if (result.spilledTo) notes.push(`[older output spilled to ${result.spilledTo}]`);

  return [header, "", "output:", result.text || "(no output yet)", ...notes].join("\n");
}
