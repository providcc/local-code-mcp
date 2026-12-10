import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

const activeChildGroups = new Set<number>();

/** Environment resolved once from the user's login shell (see captureLoginShellEnv). */
let loginShellEnv: Record<string, string> | undefined;

export interface LoginShellEnvStatus {
  attempted: boolean;
  captured: boolean;
  variableCount: number;
  shell?: string;
  error?: string;
}

function parseEnvBlock(block: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const entry of block.split("\0")) {
    if (!entry) continue;
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    env[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return env;
}

/**
 * Resolve the environment the user's terminal would have by running the login
 * shell interactively once (~/.zshrc, ~/.bashrc, ~/.profile exports: PATH,
 * nvm/conda, API tokens, SSH_AUTH_SOCK, ...). GUI apps and MCP hosts launch
 * servers with a minimal environment, which is why tools "work in Terminal"
 * but not from an agent. Bounded by a timeout; failures are non-fatal.
 */
export function captureLoginShellEnv(shell: string, timeoutMs = 5000): LoginShellEnvStatus {
  if (process.platform === "win32") {
    return { attempted: false, captured: false, variableCount: 0, error: "login shell capture is not supported on Windows" };
  }
  const startMarker = "__LOCAL_CODE_MCP_ENV_START__";
  const endMarker = "__LOCAL_CODE_MCP_ENV_END__";
  const probe = `printf '%s\\0' '${startMarker}'; env -0; printf '%s\\0' '${endMarker}'`;
  try {
    const result = spawnSync(shell, ["-ilc", probe], {
      encoding: "buffer",
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, DISABLE_AUTO_UPDATE: "true" },
    });
    if (result.error) {
      return { attempted: true, captured: false, variableCount: 0, shell, error: result.error.message };
    }
    const out = result.stdout?.toString("utf8") ?? "";
    const start = out.indexOf(`${startMarker}\0`);
    const end = out.indexOf(`${endMarker}\0`, start + 1);
    if (start === -1 || end === -1) {
      return {
        attempted: true,
        captured: false,
        variableCount: 0,
        shell,
        error: "login shell did not return an environment block",
      };
    }
    const parsed = parseEnvBlock(out.slice(start + startMarker.length + 1, end));
    for (const key of ["PWD", "OLDPWD", "SHLVL", "_"]) delete parsed[key];
    loginShellEnv = parsed;
    return { attempted: true, captured: true, variableCount: Object.keys(parsed).length, shell };
  } catch (err) {
    return {
      attempted: true,
      captured: false,
      variableCount: 0,
      shell,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function getLoginShellEnv(): Record<string, string> | undefined {
  return loginShellEnv;
}

/** Test hook: inject or clear the resolved login shell environment. */
export function setLoginShellEnv(env: Record<string, string> | undefined): void {
  loginShellEnv = env;
}

export { parseEnvBlock };

export function registerChildGroup(pid: number | undefined): void {
  if (pid && pid > 0) activeChildGroups.add(pid);
}

export function unregisterChildGroup(pid: number | undefined): void {
  if (pid && pid > 0) activeChildGroups.delete(pid);
}

export async function killProcessGroup(pid: number, graceMs = 1000): Promise<void> {
  if (!pid || pid <= 0) return;
  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
      killer.on("error", () => resolve());
      killer.on("close", () => resolve());
    });
    return;
  }

  const send = (signal: NodeJS.Signals): boolean => {
    try {
      process.kill(-pid, signal);
      return true;
    } catch {
      try {
        process.kill(pid, signal);
        return true;
      } catch {
        return false;
      }
    }
  };

  if (!send("SIGTERM")) return;
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    try {
      process.kill(-pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  send("SIGKILL");
}

export async function killAllTrackedChildGroups(): Promise<void> {
  const pids = Array.from(activeChildGroups);
  activeChildGroups.clear();
  await Promise.allSettled(pids.map((pid) => killProcessGroup(pid, 400)));
}

/** The real user home, even when the client sandbox overrides $HOME. */
export function realHomeDir(): string {
  try {
    const info = os.userInfo();
    if (info.homedir && fs.existsSync(info.homedir)) return info.homedir;
  } catch {
    // Fall through.
  }
  return os.homedir();
}

/**
 * GUI apps on macOS launch MCP servers with a minimal PATH. Discover Homebrew,
 * nvm, fnm, volta, mise, asdf, bun, pnpm, pyenv, go and cargo installations.
 */
export function augmentPath(basePath = process.env.PATH ?? ""): string {
  if (process.platform === "win32") return basePath;
  const home = realHomeDir();
  const candidates: string[] = [
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
    "/usr/local/sbin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
    path.join(home, ".local", "bin"),
    path.join(home, ".cargo", "bin"),
    path.join(home, "go", "bin"),
    path.join(home, ".bun", "bin"),
    path.join(home, "Library", "pnpm"),
    path.join(home, ".local", "share", "pnpm"),
    path.join(home, ".volta", "bin"),
    path.join(home, ".local", "share", "fnm", "aliases", "default", "bin"),
    path.join(home, ".local", "share", "mise", "shims"),
    path.join(home, ".asdf", "shims"),
    path.join(home, ".pyenv", "shims"),
  ];

  const nvmDir = path.join(home, ".nvm", "versions", "node");
  try {
    if (fs.existsSync(nvmDir)) {
      const latest = fs
        .readdirSync(nvmDir)
        .filter((v) => v.startsWith("v"))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
        .at(-1);
      if (latest) candidates.unshift(path.join(nvmDir, latest, "bin"));
    }
  } catch {
    // Ignore unreadable nvm dir.
  }

  const existing = basePath.split(":").filter(Boolean);
  const seen = new Set(existing);
  const added: string[] = [];
  for (const dir of candidates) {
    if (!seen.has(dir) && fs.existsSync(dir)) {
      seen.add(dir);
      added.push(dir);
    }
  }
  // Preserve user-configured PATH order (e.g. from the login shell). Only prepend
  // discovered tool dirs when the inherited PATH is empty or minimal macOS defaults.
  const minimalSystemDirs = new Set(["/usr/bin", "/bin", "/usr/sbin", "/sbin"]);
  const isMinimalPath = existing.length === 0 || existing.every((dir) => minimalSystemDirs.has(dir));
  return (isMinimalPath ? [...added, ...existing] : [...existing, ...added]).join(":");
}

/**
 * Build the environment for child processes. The login shell environment
 * (resolved once at startup) is merged over the process environment so tools
 * exported in ~/.zshrc / ~/.bashrc work, and the child sees the real user home
 * even when a client sandbox overrides HOME.
 */
export function buildChildEnv(overrides?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...loginShellEnv, ...overrides };
  const home = realHomeDir();
  if (process.platform !== "win32") {
    env.HOME = home;
  } else if (!env.USERPROFILE) {
    env.USERPROFILE = home;
  }
  env.PATH = augmentPath(env.PATH);
  delete env.LOCAL_CODE_MCP_TOKEN;
  return env;
}

export function shellInvocation(shell: string, command: string): { args: string[] } {
  if (process.platform === "win32") {
    const base = path.basename(shell).toLowerCase();
    if (base.includes("powershell") || base === "pwsh.exe" || base === "pwsh") {
      return { args: ["-NoLogo", "-NoProfile", "-Command", command] };
    }
    return { args: ["/d", "/s", "/c", command] };
  }
  return { args: ["-c", command] };
}

/** Bounded head + tail stream accumulator safe for split multi-byte UTF-8 chunks. */
export class StreamCapture {
  private readonly decoder = new StringDecoder("utf8");
  private head = "";
  private tail = "";
  private totalChars = 0;
  truncated = false;

  constructor(
    private readonly headLimit: number,
    private readonly tailLimit: number
  ) {}

  push(chunk: Buffer): void {
    this.appendText(this.decoder.write(chunk));
  }

  end(): void {
    const rest = this.decoder.end();
    if (rest) this.appendText(rest);
  }

  private appendText(text: string): void {
    if (!text) return;
    this.totalChars += text.length;
    if (!this.truncated) {
      if (this.head.length + text.length <= this.headLimit) {
        this.head += text;
        return;
      }
      const need = this.headLimit - this.head.length;
      if (need > 0) this.head += text.slice(0, need);
      this.truncated = true;
      const overflow = text.slice(Math.max(0, need));
      this.tail = overflow.length > this.tailLimit ? overflow.slice(-this.tailLimit) : overflow;
      return;
    }
    const combined = this.tail + text;
    this.tail = combined.length > this.tailLimit ? combined.slice(-this.tailLimit) : combined;
  }

  text(label: string): string {
    if (!this.truncated) return this.head;
    const omitted = Math.max(0, this.totalChars - this.head.length - this.tail.length);
    return `${this.head}\n... [${label} truncated: ${omitted} chars omitted] ...\n${this.tail}`;
  }

  get total(): number {
    return this.totalChars;
  }
}
