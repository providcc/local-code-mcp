import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

const activeChildGroups = new Set<number>();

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
  return [...added, ...existing].join(":");
}

/**
 * Build the environment for child processes. In de-sandbox mode the child
 * should see the real user home rather than a sandbox home directory.
 */
export function buildChildEnv(overrides?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...overrides };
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
