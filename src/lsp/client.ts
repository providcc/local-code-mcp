import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  ApplyWorkspaceEditRequest,
  CancellationTokenSource,
  ConfigurationRequest,
  createProtocolConnection,
  DidChangeConfigurationNotification,
  DidChangeTextDocumentNotification,
  DidCloseTextDocumentNotification,
  DidOpenTextDocumentNotification,
  InitializeRequest,
  InitializedNotification,
  PositionEncodingKind,
  PublishDiagnosticsNotification,
  TextDocumentSyncKind,
  WorkDoneProgressCreateRequest,
  WorkspaceFoldersRequest,
  type Diagnostic,
  type Position,
  type ProtocolConnection,
  type ServerCapabilities,
} from "vscode-languageserver-protocol/node";
import { SERVER_NAME, VERSION } from "../constants/version.js";
import { killProcessGroup, registerChildGroup, unregisterChildGroup } from "../utils/shell.js";
import type { LspTarget } from "./servers.js";

export const LSP_STARTUP_MS = 15_000;
export const LSP_REQUEST_MS = 15_000;
const MAX_DOCUMENTS = 24;
const MAX_DIAGNOSTIC_URIS = 128;

interface OpenDocument {
  digest: string;
  version: number;
  end: Position;
}

export class LspTimeout extends Error {
  constructor(method: string) {
    super(`Language server timed out during ${method}.`);
  }
}

function settingsSection(settings: Record<string, unknown>, section?: string): unknown {
  if (!section) return settings;
  if (Object.hasOwn(settings, section)) return settings[section];
  let value: unknown = settings;
  for (const key of section.split(".")) {
    if (typeof value !== "object" || !value || !Object.hasOwn(value, key)) return null;
    value = (value as Record<string, unknown>)[key];
  }
  return value ?? null;
}

export class LspClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly connection: ProtocolConnection;
  private readonly documents = new Map<string, OpenDocument>();
  private readonly diagnostics = new Map<string, { items: Diagnostic[]; seq: number; version?: number }>();
  private readonly diagnosticWaiters = new Map<string, Array<() => void>>();
  private diagnosticsSeq = 0;
  private readonly exited: Promise<void>;
  private readonly workspace;
  private failure?: string;
  private closed = false;
  private stopping?: Promise<void>;
  private capabilities?: ServerCapabilities;

  constructor(private readonly target: LspTarget) {
    const { executable, root, env, server } = target;
    this.workspace = [{ uri: pathToFileURL(root).href, name: path.basename(root) || root }];
    this.child = spawn(executable, server.command.slice(1), {
      cwd: root, env, detached: process.platform !== "win32", windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    });
    registerChildGroup(this.child.pid);
    this.child.stderr.resume();
    this.connection = createProtocolConnection(this.child.stdout, this.child.stdin);
    this.exited = new Promise((resolve) => this.child.once("close", (code, signal) => {
      this.closeConnection(`exited (${signal ?? code ?? "unknown status"})`);
      unregisterChildGroup(this.child.pid);
      resolve();
    }));
    this.child.on("error", (err) => this.closeConnection(err.message));
    this.connection.onClose(() => this.closeConnection("closed the LSP connection"));
    this.connection.onRequest(WorkspaceFoldersRequest.type, () => this.workspace);
    this.connection.onRequest(ConfigurationRequest.type, ({ items }) =>
      items.map(({ section }) => settingsSection(server.settings ?? {}, section))
    );
    this.connection.onRequest(WorkDoneProgressCreateRequest.type, () => undefined);
    this.connection.onRequest(ApplyWorkspaceEditRequest.type, () => ({
      applied: false,
      failureReason: "The lsp tool only supports navigation and inspection.",
    }));
    this.connection.onNotification(PublishDiagnosticsNotification.type, ({ uri, version, diagnostics }) => {
      const openDoc = this.documents.get(uri);
      if (version !== undefined && openDoc !== undefined && version < openDoc.version) return;
      this.diagnosticsSeq += 1;
      if (this.diagnostics.has(uri)) {
        this.diagnostics.delete(uri);
      } else if (this.diagnostics.size >= MAX_DIAGNOSTIC_URIS) {
        const oldest = this.diagnostics.keys().next().value;
        if (oldest !== undefined) this.diagnostics.delete(oldest);
      }
      this.diagnostics.set(uri, { items: diagnostics, seq: this.diagnosticsSeq, version });
      const waiters = this.diagnosticWaiters.get(uri);
      if (waiters) {
        this.diagnosticWaiters.delete(uri);
        for (const resolve of waiters) resolve();
      }
    });
    this.connection.listen();
  }

  get usable(): boolean {
    return !this.closed && this.stopping === undefined;
  }

  private closeConnection(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.failure = reason;
    for (const waiters of this.diagnosticWaiters.values()) {
      for (const resolve of waiters) resolve();
    }
    this.diagnosticWaiters.clear();
    this.connection.dispose();
  }

  async initialize(): Promise<void> {
    try {
      const { capabilities } = await this.request<{ capabilities: ServerCapabilities }>(
        InitializeRequest.method,
        {
          processId: process.pid,
          clientInfo: { name: SERVER_NAME, version: VERSION },
          rootPath: this.target.root,
          rootUri: this.workspace[0]!.uri,
          workspaceFolders: this.workspace,
          initializationOptions: this.target.server.initialization,
          capabilities: {
            general: { positionEncodings: [PositionEncodingKind.UTF16] },
            workspace: { configuration: true, workspaceFolders: true, applyEdit: false },
            textDocument: {
              definition: { linkSupport: true },
              implementation: { linkSupport: true },
              documentSymbol: { hierarchicalDocumentSymbolSupport: true },
              hover: { contentFormat: ["markdown", "plaintext"] },
              publishDiagnostics: {},
            },
          },
        },
        Date.now() + LSP_STARTUP_MS
      );
      if (capabilities.positionEncoding && capabilities.positionEncoding !== PositionEncodingKind.UTF16) {
        throw new Error(`Unsupported position encoding: ${capabilities.positionEncoding}.`);
      }
      await this.connection.sendNotification(InitializedNotification.type, {});
      if (this.target.server.settings) {
        await this.connection.sendNotification(DidChangeConfigurationNotification.type, {
          settings: this.target.server.settings,
        });
      }
      this.capabilities = capabilities;
    } catch (err) {
      throw new Error(`Could not initialize ${this.target.server.id}: ${this.failure ?? (err instanceof Error ? err.message : String(err))}`);
    }
  }

  supports(capability: keyof ServerCapabilities): boolean {
    return Boolean(this.capabilities?.[capability]);
  }

  async request<Result>(method: string, params: unknown, deadline: number): Promise<Result> {
    if (this.closed) throw new Error(`${this.target.server.id} ${this.failure ?? "is unavailable"}.`);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new LspTimeout(method);
    const cancellation = new CancellationTokenSource();
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new LspTimeout(method));
          cancellation.cancel();
        }, remaining);
      });
      return await Promise.race([this.connection.sendRequest<Result>(method, params, cancellation.token), timeout]);
    } catch (err) {
      if (this.closed && this.failure && !(err instanceof LspTimeout)) {
        throw new Error(`${this.target.server.id} ${this.failure}.`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
      cancellation.dispose();
    }
  }

  async syncDocument(uri: string, languageId: string, text: string, end: Position): Promise<boolean> {
    const sync = this.capabilities?.textDocumentSync;
    if (!sync || (typeof sync === "object" && (sync.openClose === false || (!sync.openClose && !sync.change)))) return false;
    const change = typeof sync === "number" ? sync : sync.change;
    const digest = createHash("sha256").update(text).digest("hex");
    const previous = this.documents.get(uri);
    let next = previous;
    let changed = false;
    if (previous?.digest !== digest) {
      changed = true;
      if (!previous || !change) {
        if (previous) await this.closeDocument(uri);
        if (this.documents.size >= MAX_DOCUMENTS) {
          await this.closeDocument(this.documents.keys().next().value!);
        }
        next = { digest, version: 1, end };
        await this.connection.sendNotification(DidOpenTextDocumentNotification.type, {
          textDocument: { uri, languageId, version: next.version, text },
        });
      } else {
        next = { digest, version: previous.version + 1, end };
        const contentChanges = change === TextDocumentSyncKind.Incremental
          ? [{ range: { start: { line: 0, character: 0 }, end: previous.end }, text }]
          : [{ text }];
        await this.connection.sendNotification(DidChangeTextDocumentNotification.type, {
          textDocument: { uri, version: next.version }, contentChanges,
        });
      }
    }
    this.documents.delete(uri);
    if (next) this.documents.set(uri, next);
    return changed;
  }

  getDiagnosticsSeq(): number {
    return this.diagnosticsSeq;
  }

  async waitForDiagnostics(uri: string, afterSeq: number, timeoutMs: number): Promise<Diagnostic[]> {
    const current = this.diagnostics.get(uri);
    if (current && current.seq > afterSeq) return current.items;
    if (this.closed || timeoutMs <= 0) return current?.items ?? [];
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        const list = this.diagnosticWaiters.get(uri);
        if (list) {
          const idx = list.indexOf(done);
          if (idx >= 0) list.splice(idx, 1);
          if (list.length === 0) this.diagnosticWaiters.delete(uri);
        }
        resolve();
      }, timeoutMs);
      const done = (): void => {
        clearTimeout(timer);
        resolve();
      };
      const list = this.diagnosticWaiters.get(uri);
      if (list) list.push(done);
      else this.diagnosticWaiters.set(uri, [done]);
    });
    return this.diagnostics.get(uri)?.items ?? [];
  }

  private async closeDocument(uri: string): Promise<void> {
    await this.connection.sendNotification(DidCloseTextDocumentNotification.type, { textDocument: { uri } });
    this.documents.delete(uri);
    this.diagnostics.delete(uri);
  }

  stop(): Promise<void> {
    this.stopping ??= this.stopProcess();
    return this.stopping;
  }

  private async stopProcess(): Promise<void> {
    if (!this.closed && this.capabilities) {
      try {
        await this.request("shutdown", null, Date.now() + 350);
        await this.connection.sendNotification("exit");
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([this.exited, new Promise<void>((resolve) => { timer = setTimeout(resolve, 300); })]);
        clearTimeout(timer);
      } catch {
        // Fall through to process group cleanup for a stuck or exited server.
      }
    }
    this.closeConnection("was stopped");
    this.child.stdin.destroy();
    const pid = this.child.pid;
    if (pid) await killProcessGroup(pid, 350);
    unregisterChildGroup(pid);
  }
}
