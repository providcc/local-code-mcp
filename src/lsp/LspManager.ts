import type { Diagnostic } from "vscode-languageserver-protocol";
import { LspClient, LspTimeout, LSP_REQUEST_MS, LSP_STARTUP_MS } from "./client.js";
import type { LspTarget } from "./servers.js";

const MAX_SESSIONS = 4;

async function withinDeadline<T>(work: Promise<T>, deadline: number, operation: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new LspTimeout(operation)), Math.max(0, deadline - Date.now()));
    })]);
  } finally {
    clearTimeout(timer);
  }
}

interface Session {
  client: LspClient;
  ready: Promise<void>;
  tail: Promise<void>;
  pending: number;
  lastUsed: number;
}

export class LspManager {
  private readonly sessions = new Map<string, Session>();
  private readonly retiring = new Set<Promise<void>>();
  private closing = false;

  hasActiveSession(target: LspTarget): boolean {
    const key = JSON.stringify([target.server.id, target.root]);
    const session = this.sessions.get(key);
    return Boolean(session && session.client.usable);
  }

  async collectDiagnostics(
    target: LspTarget,
    uri: string,
    text: string,
    opts: { onlyIfActive?: boolean; waitMs?: number } = {}
  ): Promise<Diagnostic[] | undefined> {
    if (opts.onlyIfActive && !this.hasActiveSession(target)) return undefined;
    const waitMs = opts.waitMs ?? 1200;
    return await this.run(target, async (client) => {
      const lines = text.split(/\r\n|\n|\r/);
      const end = { line: lines.length - 1, character: lines.at(-1)!.length };
      const beforeSeq = client.getDiagnosticsSeq();
      const changed = await client.syncDocument(uri, target.languageId, text, end);
      return await client.waitForDiagnostics(uri, changed ? beforeSeq : 0, waitMs);
    });
  }

  async run<T>(target: LspTarget, operation: (client: LspClient, deadline: number) => Promise<T>): Promise<T> {
    if (this.closing) throw new Error("Language servers are shutting down.");
    const key = JSON.stringify([target.server.id, target.root]);
    let session = this.sessions.get(key);
    if (session && !session.client.usable) {
      this.retire(key, session);
      session = undefined;
    }
    if (!session) {
      if (this.sessions.size >= MAX_SESSIONS) {
        const idle = [...this.sessions].filter(([, item]) => item.pending === 0)
          .sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
        if (!idle) throw new Error("All language server sessions are busy. Retry after another LSP request finishes.");
        this.retire(...idle);
      }
      const client = new LspClient(target);
      const ready = withinDeadline(client.initialize(), Date.now() + LSP_STARTUP_MS, "initialization").catch((err: unknown) => {
        const failed = this.sessions.get(key);
        if (failed?.client === client) this.retire(key, failed);
        throw err;
      });
      session = { client, ready, tail: Promise.resolve(), pending: 0, lastUsed: Date.now() };
      this.sessions.set(key, session);
    }

    const active = session;
    const deadline = Date.now() + LSP_STARTUP_MS + LSP_REQUEST_MS;
    active.pending += 1;
    const result = active.tail.then(async () => {
      await active.ready;
      const requestDeadline = Math.min(deadline, Date.now() + LSP_REQUEST_MS);
      if (Date.now() >= requestDeadline) throw new Error("LSP request expired while waiting for the language server.");
      if (!active.client.usable) throw new Error(`${target.server.id} is unavailable. Retry to restart it.`);
      try {
        return await withinDeadline(operation(active.client, requestDeadline), requestDeadline, "the operation");
      } catch (err) {
        if (err instanceof LspTimeout || !active.client.usable) this.retire(key, active);
        throw err;
      }
    });
    active.tail = result.then(() => {}, () => {});
    try {
      return await result;
    } finally {
      active.pending -= 1;
      active.lastUsed = Date.now();
    }
  }

  private retire(key: string, session: Session): void {
    if (this.sessions.get(key) !== session) return;
    this.sessions.delete(key);
    const cleanup = session.client.stop().catch(() => {});
    this.retiring.add(cleanup);
    void cleanup.then(() => this.retiring.delete(cleanup));
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    for (const [key, session] of this.sessions) this.retire(key, session);
    await Promise.all(this.retiring);
  }
}
