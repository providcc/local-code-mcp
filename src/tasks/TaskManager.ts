import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Config } from "../context/config.js";
import type { Logger } from "../utils/logger.js";
import type { PathPolicy } from "../utils/pathPolicy.js";
import {
  buildChildEnv,
  killProcessGroup,
  registerChildGroup,
  shellInvocation,
  unregisterChildGroup,
} from "../utils/shell.js";
import { truncateMiddle } from "../utils/text.js";

const MAX_RETAINED_TASKS = 64;

export type TaskStatus = "running" | "exited" | "stopped";

interface TaskRecord {
  id: string;
  pid: number;
  command: string;
  cwd: string;
  status: TaskStatus;
  exitCode: number | null;
  signal: string | null;
  startedAt: number;
  endedAt?: number;
  child: ReturnType<typeof spawn>;
  output: string;
  /** Absolute character index of output[0] since task start. */
  startChar: number;
  totalChars: number;
  /** Absolute index of the incremental command_status cursor. */
  readCursor: number;
  spillPath?: string;
  spillBytes: number;
  waiters: Set<() => void>;
  timeout?: NodeJS.Timeout;
}

export interface TaskReadResult {
  id: string;
  command: string;
  cwd: string;
  status: TaskStatus;
  exitCode: number | null;
  signal: string | null;
  pid: number;
  durationMs: number;
  text: string;
  truncated: boolean;
  remainingChars: number;
  spilledTo?: string;
  totalChars: number;
}

export interface StartOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  /** Allocate a pseudo-terminal (macOS only) so interactive programs behave like in Terminal. */
  tty?: boolean;
}

export class TaskManager {
  private readonly tasks = new Map<string, TaskRecord>();
  private sequence = 1;

  constructor(
    private readonly config: Config,
    private readonly policy: PathPolicy,
    private readonly logger: Logger,
    private readonly outputDir: string
  ) {}

  private runningCount(): number {
    let count = 0;
    for (const task of this.tasks.values()) if (task.status === "running") count += 1;
    return count;
  }

  private notifyWaiters(record: TaskRecord): void {
    for (const resolve of record.waiters) resolve();
    record.waiters.clear();
  }

  private pruneFinished(): void {
    if (this.tasks.size < MAX_RETAINED_TASKS) return;
    const finished = Array.from(this.tasks.values())
      .filter((task) => task.status !== "running")
      .sort((a, b) => a.startedAt - b.startedAt);
    while (this.tasks.size >= MAX_RETAINED_TASKS && finished.length > 0) {
      const victim = finished.shift();
      if (victim) this.tasks.delete(victim.id);
    }
  }

  private append(record: TaskRecord, text: string): void {
    if (!text) return;
    record.output += text;
    record.totalChars += text.length;
    // The byte limit doubles as the retained character budget (16 MiB by default).
    const cap = this.config.maxCommandOutputBytes;
    if (record.output.length <= cap) return;

    const drop = record.output.length - cap;
    const dropped = record.output.slice(0, drop);
    record.output = record.output.slice(drop);
    record.startChar += drop;
    try {
      if (!record.spillPath) {
        fs.mkdirSync(this.outputDir, { recursive: true, mode: 0o700 });
        record.spillPath = path.join(this.outputDir, `${record.id}.log`);
      }
      fs.appendFileSync(record.spillPath, dropped, { mode: 0o600 });
      record.spillBytes += Buffer.byteLength(dropped, "utf8");
    } catch {
      // Spilling is best effort; the retained window is still valid.
    }
  }

  start(command: string, options: StartOptions = {}): TaskRecord {
    if (this.runningCount() >= this.config.maxTasks) {
      throw new Error(
        `Maximum concurrent background tasks reached (${this.config.maxTasks}). Stop one with send_command_input Terminate=true first.`
      );
    }
    this.pruneFinished();

    const cwd = this.policy.resolve(options.cwd, { mustExist: true });
    if (!fs.statSync(cwd).isDirectory()) throw new Error(`Cwd is not a directory: ${cwd}`);

    const id = `cmd-${this.sequence++}`;
    const invocation = shellInvocation(this.config.shell, command);
    // PTY mode: python3's pty.spawn gives the command a real terminal while our
    // side stays on pipes (macOS `script` refuses non-tty stdout).
    const useTty = options.tty === true && process.platform !== "win32";
    const binary = useTty ? this.config.pythonPath : this.config.shell;
    // Use pty.fork() directly so SIGTERM/SIGINT can be forwarded to the PTY
    // child's own process group (pty.fork calls setsid, detaching it from ours).
    const ptyRunner = [
      "import errno,os,pty,select,signal,sys,time",
      "pid,fd=pty.fork()",
      "if pid==0:",
      "  try:",
      "    os.execvp(sys.argv[1],sys.argv[1:])",
      "  except OSError as e:",
      "    sys.stderr.write(f'{e}\\n')",
      "    os._exit(127)",
      "def _exit_code(s):",
      "  return os.WEXITSTATUS(s) if os.WIFEXITED(s) else (128+os.WTERMSIG(s) if os.WIFSIGNALED(s) else 1)",
      "def _write_all(target,data):",
      "  while data:",
      "    n=os.write(target,data)",
      "    data=data[n:]",
      "def _stop(signum,_frame):",
      "  try:",
      "    os.killpg(pid,signal.SIGTERM)",
      "  except OSError:",
      "    pass",
      "  end=time.monotonic()+0.25",
      "  while time.monotonic()<end:",
      "    try:",
      "      wpid,s=os.waitpid(pid,os.WNOHANG)",
      "      if wpid==pid:",
      "        os._exit(_exit_code(s))",
      "    except ChildProcessError:",
      "      os._exit(128+signum)",
      "    time.sleep(0.02)",
      "  try:",
      "    os.killpg(pid,signal.SIGKILL)",
      "  except OSError:",
      "    pass",
      "  try:",
      "    os.waitpid(pid,0)",
      "  except ChildProcessError:",
      "    pass",
      "  os._exit(128+signum)",
      "signal.signal(signal.SIGTERM,_stop)",
      "signal.signal(signal.SIGINT,_stop)",
      "sin,sout,sin_open=sys.stdin.fileno(),sys.stdout.fileno(),True",
      "while True:",
      "  rfds=[fd]+([sin] if sin_open else [])",
      "  try:",
      "    r,_,_=select.select(rfds,[],[])",
      "  except InterruptedError:",
      "    continue",
      "  if fd in r:",
      "    try:",
      "      data=os.read(fd,4096)",
      "    except OSError as e:",
      "      if e.errno==errno.EIO:",
      "        break",
      "      raise",
      "    if not data:",
      "      break",
      "    try:",
      "      _write_all(sout,data)",
      "    except OSError:",
      "      break",
      "  if sin_open and sin in r:",
      "    data=os.read(sin,4096)",
      "    if not data:",
      "      sin_open=False",
      "    else:",
      "      try:",
      "        _write_all(fd,data)",
      "      except OSError:",
      "        sin_open=False",
      "try:",
      "  os.close(fd)",
      "except OSError:",
      "  pass",
      "_,s=os.waitpid(pid,0)",
      "sys.exit(_exit_code(s))",
    ].join("\n");
    const child = spawn(
      binary,
      useTty ? ["-c", ptyRunner, this.config.shell, ...invocation.args] : invocation.args,
      {
        cwd,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
        env: buildChildEnv(options.env),
      }
    );

    if (!child.pid) {
      child.once("error", () => {});
      throw new Error(`Failed to spawn command with ${useTty ? "PTY helper" : "shell"} "${binary}".`);
    }
    registerChildGroup(child.pid);

    const record: TaskRecord = {
      id,
      pid: child.pid,
      command,
      cwd,
      status: "running",
      exitCode: null,
      signal: null,
      startedAt: Date.now(),
      child,
      output: "",
      startChar: 0,
      totalChars: 0,
      readCursor: 0,
      spillBytes: 0,
      waiters: new Set(),
    };
    this.tasks.set(id, record);

    child.stdin?.on("error", () => {
      // Ignore EPIPE / broken pipe when the process closes stdin or exits mid-write.
    });
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => this.append(record, chunk));
    child.stderr?.on("data", (chunk: string) => this.append(record, chunk));
    child.on("error", (err) => {
      unregisterChildGroup(child.pid);
      this.append(record, `[spawn error: ${err.message}]\n`);
      record.status = "exited";
      record.exitCode = -1;
      record.endedAt = Date.now();
      this.notifyWaiters(record);
    });
    child.on("close", (code, signal) => {
      unregisterChildGroup(child.pid);
      if (record.timeout) clearTimeout(record.timeout);
      if (record.status === "running") record.status = "exited";
      record.exitCode = code;
      record.signal = signal ? String(signal) : null;
      record.endedAt = Date.now();
      this.notifyWaiters(record);
      this.logger.info("command exited", { task: id, pid: record.pid, exitCode: code, signal });
    });

    if (options.timeoutMs && options.timeoutMs > 0) {
      record.timeout = setTimeout(() => {
        if (record.status !== "running") return;
        this.append(record, `\n[timeout after ${options.timeoutMs}ms: terminating process group]\n`);
        void killProcessGroup(record.pid, 1000);
      }, options.timeoutMs);
      record.timeout.unref?.();
    }

    this.logger.info("command started", { task: id, pid: record.pid });
    return record;
  }

  get(id: string): TaskRecord | undefined {
    return this.tasks.get(id);
  }

  async waitForExit(id: string, waitMs: number): Promise<void> {
    const record = this.tasks.get(id);
    if (!record || record.status !== "running" || waitMs <= 0) return;
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        record.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      record.waiters.add(done);
    });
  }

  /** Read incremental output since the last command_status call. */
  readIncremental(id: string, maxChars: number, filter?: string): TaskReadResult {
    const record = this.require(id);
    const skipped = Math.max(0, record.startChar - record.readCursor);
    const begin = Math.max(record.readCursor, record.startChar);
    const offset = begin - record.startChar;
    let slice = record.output.slice(offset, offset + maxChars);
    record.readCursor = begin + slice.length;
    const truncated = begin + maxChars < record.totalChars;
    if (filter) slice = this.filterLines(slice, filter);
    if (skipped > 0) {
      const spillNote = record.spillPath ? ` (see ${record.spillPath})` : "";
      slice = `[... ${skipped} unread chars spilled before this window${spillNote} ...]\n${slice}`;
    }
    const result = this.buildReadResult(record, slice, truncated);
    if (record.status !== "running" && record.readCursor >= record.totalChars) {
      record.output = "";
      record.startChar = record.totalChars;
    }
    return result;
  }

  /**
   * Read output for a synchronously completed command: when it exceeds maxChars,
   * return head + tail via truncateMiddle so final error/summary lines stay visible.
   */
  readCompleted(id: string, maxChars: number): TaskReadResult {
    const record = this.require(id);
    const full = record.output;
    record.readCursor = record.totalChars;
    const truncated = full.length > maxChars || record.startChar > 0;
    if (truncated) this.spillFullOutput(record, full);
    let slice = full.length > maxChars ? truncateMiddle(full, maxChars, "output") : full;
    if (record.startChar > 0) {
      const spillNote = record.spillPath ? ` (see ${record.spillPath})` : "";
      slice = `[... ${record.startChar} earlier chars spilled before this window${spillNote} ...]\n${slice}`;
    }
    const result = this.buildReadResult(record, slice, truncated);
    record.output = "";
    record.startChar = record.totalChars;
    return result;
  }

  private filterLines(text: string, filter: string): string {
    const needle = filter.toLowerCase();
    const matched = text.split(/\r?\n/).filter((line) => line.toLowerCase().includes(needle));
    return matched.length > 0 ? matched.join("\n") : `(no lines matching "${filter}")`;
  }

  /**
   * Preserve output that a synchronous read would otherwise discard when it
   * exceeds the inline budget. The spill file then holds the full output,
   * mirroring OpenCode's `fullOutputPath`.
   */
  private spillFullOutput(record: TaskRecord, text: string): void {
    const target = record.spillPath ?? path.join(this.outputDir, `${record.id}.log`);
    try {
      fs.mkdirSync(this.outputDir, { recursive: true, mode: 0o700 });
      fs.appendFileSync(target, text, { mode: 0o600 });
      record.spillBytes += Buffer.byteLength(text, "utf8");
      record.spillPath = target;
    } catch {
      // Best effort: the truncated preview is still returned.
    }
  }

  private buildReadResult(record: TaskRecord, text: string, truncated: boolean): TaskReadResult {
    const status: TaskStatus = record.status;
    return {
      id: record.id,
      command: record.command,
      cwd: record.cwd,
      status,
      exitCode: record.exitCode,
      signal: record.signal,
      pid: record.pid,
      durationMs: (record.endedAt ?? Date.now()) - record.startedAt,
      text,
      truncated,
      remainingChars: Math.max(0, record.totalChars - record.readCursor),
      ...(record.spillPath ? { spilledTo: record.spillPath } : {}),
      totalChars: record.totalChars,
    };
  }

  private require(id: string): TaskRecord {
    const record = this.tasks.get(id);
    if (!record) throw new Error(`Unknown command_id: ${id}.`);
    return record;
  }

  sendInput(id: string, input: string): void {
    const record = this.require(id);
    if (record.status !== "running") throw new Error(`${record.id} is not running (status=${record.status}).`);
    if (!record.child.stdin || record.child.stdin.destroyed || record.child.stdin.writableEnded) {
      throw new Error(`${record.id} has no writable stdin.`);
    }
    record.child.stdin.write(input);
  }

  async terminate(id: string): Promise<string> {
    const record = this.require(id);
    if (record.status !== "running") {
      return `${record.id} is already ${record.status} (exit=${record.exitCode ?? "-"}).`;
    }
    if (record.timeout) clearTimeout(record.timeout);
    record.status = "stopped";
    record.endedAt = Date.now();
    this.notifyWaiters(record);
    await killProcessGroup(record.pid, 2000);
    try {
      record.child.stdin?.end();
    } catch {
      // Ignore.
    }
    this.logger.info("command terminated", { task: record.id, pid: record.pid });
    return `Terminated ${record.id} (pid=${record.pid}).`;
  }

  async shutdown(): Promise<void> {
    const running = Array.from(this.tasks.values()).filter((task) => task.status === "running");
    await Promise.allSettled(running.map((task) => killProcessGroup(task.pid, 500)));
  }

  counts(): { running: number; total: number } {
    let running = 0;
    for (const task of this.tasks.values()) if (task.status === "running") running += 1;
    return { running, total: this.tasks.size };
  }
}
