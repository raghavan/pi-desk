/**
 * Code navigation: a client for the TypeScript language server.
 *
 * "Localized indexing" is how this stays fast. Nothing is indexed up front and
 * nothing is crawled. The server process is started the first time a question
 * is asked, exactly one document is ever "open" in it (the file in the reader),
 * and the server itself loads only the tsconfig project that file belongs to,
 * when it is first asked about it. Other parts of a repository are never read.
 *
 * It follows the same rules as the Pi transport (`pi-process.ts`): typed
 * requests matched to replies by id, a timeout on every request, and a crash
 * fails what was pending and is repaired by starting again on the next question.
 *
 * The server is `tsc --lsp --stdio` from the TypeScript 7 this app ships with,
 * started as its native binary (no Node process in between).
 */
import { spawn as nodeSpawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { DocumentSymbol, Hover, InitializeResult, Location, LocationLink, Range, SymbolInformation } from "vscode-languageserver-protocol";
import type { CodeLocation, CodePosition, OutlineItem } from "../../shared/queries.ts";
import { createLspFramer, encodeLspMessage } from "./lsp-framing.ts";

/** File types the TypeScript server understands, with the name LSP uses for each. */
const LANGUAGE_IDS: Readonly<Record<string, string>> = {
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "typescriptreact",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "javascriptreact",
};

export function isNavigable(path: string): boolean {
  return Object.hasOwn(LANGUAGE_IDS, extname(path).toLowerCase());
}

/** Where this app's own TypeScript keeps its native binary and its library declarations. */
export function locateTypeScript(): { command: string; libDir: string } {
  const manifest = fileURLToPath(import.meta.resolve(`@typescript/typescript-${process.platform}-${process.arch}/package.json`));
  const libDir = join(dirname(manifest), "lib");
  const command = join(libDir, process.platform === "win32" ? "tsc.exe" : "tsc");
  if (!existsSync(command)) throw new CodeIntelError(`TypeScript's language server was not found at ${command}. Run "npm install".`);
  return { command, libDir };
}

export class CodeIntelError extends Error {
  override readonly name = "CodeIntelError";
}

export interface CodeIntelOptions {
  projectDir: string;
  command: string;
  args?: readonly string[];
  requestTimeoutMs?: number;
  spawn?: (command: string, args: readonly string[], cwd: string) => ChildProcess;
}

interface Pending {
  resolve(result: unknown): void;
  reject(err: Error): void;
  timer: NodeJS.Timeout;
}

interface Connection {
  child: ChildProcess;
  pending: Map<number, Pending>;
  nextId: number;
  /** The one document open in the server, if any. */
  open: { uri: string; text: string } | null;
}

/** LSP's numeric symbol kinds, in words. Index = kind number. */
const SYMBOL_KINDS = [
  "", "file", "module", "namespace", "package", "class", "method", "property", "field", "constructor", "enum", "interface", "function",
  "variable", "constant", "string", "number", "boolean", "array", "object", "key", "null", "enum member", "struct", "event", "operator", "type parameter",
];

export class CodeIntel {
  private readonly options: CodeIntelOptions;
  private connection: Promise<Connection> | null = null;

  constructor(options: CodeIntelOptions) {
    this.options = options;
  }

  /** How many times the server process has been started (for tests and diagnostics). */
  starts = 0;

  // ---- questions ------------------------------------------------------------

  async outline(path: string, text: string): Promise<OutlineItem[]> {
    const result = await this.ask<Array<DocumentSymbol | SymbolInformation> | null>(path, text, "textDocument/documentSymbol", {});
    const items: OutlineItem[] = [];
    const walk = (symbols: ReadonlyArray<DocumentSymbol | SymbolInformation>, depth: number) => {
      for (const symbol of symbols) {
        const range = "selectionRange" in symbol ? symbol.selectionRange : symbol.location.range;
        items.push({ name: symbol.name, kind: SYMBOL_KINDS[symbol.kind] ?? "symbol", depth, ...fromLsp(range.start) });
        if ("children" in symbol && symbol.children) walk(symbol.children, depth + 1);
      }
    };
    walk(result ?? [], 0);
    return items;
  }

  async definition(path: string, text: string, at: CodePosition): Promise<CodeLocation[]> {
    const result = await this.ask<Location | Array<Location | LocationLink> | null>(path, text, "textDocument/definition", { position: toLsp(at) });
    return toLocations(result);
  }

  async references(path: string, text: string, at: CodePosition): Promise<CodeLocation[]> {
    const result = await this.ask<Location[] | null>(path, text, "textDocument/references", { position: toLsp(at), context: { includeDeclaration: true } });
    return toLocations(result);
  }

  async hover(path: string, text: string, at: CodePosition): Promise<string | null> {
    const result = await this.ask<Hover | null>(path, text, "textDocument/hover", { position: toLsp(at) });
    if (!result) return null;
    const parts = Array.isArray(result.contents) ? result.contents : [result.contents];
    const said = parts.map((part) => (typeof part === "string" ? part : part.value)).join("\n\n").trim();
    return said === "" ? null : said;
  }

  /** Shut the server down. A later question starts a new one. */
  async stop(): Promise<void> {
    const starting = this.connection;
    this.connection = null;
    if (!starting) return;
    const connection = await starting.catch(() => null);
    if (!connection || connection.child.exitCode !== null) return;
    const exited = new Promise<void>((resolve) => connection.child.once("exit", () => resolve()));
    try {
      await this.request(connection, "shutdown", undefined, 1500);
      this.notify(connection, "exit", undefined);
    } catch {
      // Not answering: fall through to the signal.
    }
    const gone = await Promise.race([exited.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 1500).unref())]);
    if (!gone) connection.child.kill("SIGKILL");
  }

  // ---- internals --------------------------------------------------------------

  /** Make `path` the open document, then ask one question about it. */
  private async ask<T>(path: string, text: string, method: string, params: Record<string, unknown>): Promise<T> {
    if (!isNavigable(path)) throw new CodeIntelError(`There is no code navigation for ${extname(path) || "this kind of"} files yet.`);
    const connection = await this.connect();
    const uri = pathToFileURL(path).href;
    if (connection.open?.uri !== uri || connection.open.text !== text) {
      // One open document at a time: the reader shows one file, and the server's work is bounded by it.
      if (connection.open) this.notify(connection, "textDocument/didClose", { textDocument: { uri: connection.open.uri } });
      const languageId = LANGUAGE_IDS[extname(path).toLowerCase()] ?? "typescript";
      this.notify(connection, "textDocument/didOpen", { textDocument: { uri, languageId, version: 1, text } });
      connection.open = { uri, text };
    }
    return (await this.request(connection, method, { textDocument: { uri }, ...params })) as T;
  }

  private connect(): Promise<Connection> {
    this.connection ??= this.start().catch((err: unknown) => {
      this.connection = null; // let the next question try again
      throw err;
    });
    return this.connection;
  }

  private async start(): Promise<Connection> {
    this.starts++;
    const { projectDir, command } = this.options;
    const args = this.options.args ?? ["--lsp", "--stdio"];
    const child = this.options.spawn ? this.options.spawn(command, args, projectDir) : nodeSpawn(command, [...args], { cwd: projectDir, stdio: ["pipe", "pipe", "ignore"] });
    const connection: Connection = { child, pending: new Map(), nextId: 1, open: null };

    const framer = createLspFramer({ onMessage: (message) => this.onMessage(connection, message) });
    child.stdout?.on("data", (chunk: Buffer) => framer.push(chunk));
    child.stdin?.on("error", () => {}); // a closed pipe is reported by "exit"
    const gone = (reason: string) => {
      for (const pending of connection.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new CodeIntelError(reason));
      }
      connection.pending.clear();
      void this.connection?.then(
        (current) => {
          if (current === connection) this.connection = null;
        },
        () => undefined, // it never came up: `connect()` has already cleared it
      );
    };
    child.once("error", (err) => gone(`The language server could not be started: ${err.message}`));
    child.once("exit", () => gone("The language server stopped. It will be restarted on the next request."));

    const root = pathToFileURL(projectDir).href;
    const init = (await this.request(connection, "initialize", {
      processId: process.pid,
      rootUri: root,
      workspaceFolders: [{ uri: root, name: "project" }],
      capabilities: {
        general: { positionEncodings: ["utf-16"] },
        textDocument: {
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          definition: { linkSupport: true },
          hover: { contentFormat: ["markdown", "plaintext"] },
        },
      },
    })) as InitializeResult;
    // Columns are only right if both sides count the same way. UTF-16 is LSP's default and Monaco's unit.
    const encoding = init.capabilities.positionEncoding ?? "utf-16";
    if (encoding !== "utf-16") {
      child.kill();
      throw new CodeIntelError(`The language server counts columns in ${encoding}, which this app does not handle.`);
    }
    this.notify(connection, "initialized", {});
    return connection;
  }

  private onMessage(connection: Connection, message: unknown): void {
    if (typeof message !== "object" || message === null) return;
    const m = message as { id?: number | string; method?: string; result?: unknown; error?: { message?: string }; params?: { items?: unknown[] } };
    if (m.method === undefined) {
      // A reply to one of our requests.
      const pending = typeof m.id === "number" ? connection.pending.get(m.id) : undefined;
      if (!pending || typeof m.id !== "number") return;
      connection.pending.delete(m.id);
      clearTimeout(pending.timer);
      if (m.error) pending.reject(new CodeIntelError(m.error.message ?? "The language server reported an error."));
      else pending.resolve(m.result);
    } else if (m.id !== undefined) {
      // The server asking us something (settings, capability registration). An
      // answer is owed or it may wait for one. The one setting we do give:
      // never download type packages (see `no-network.ts` for the enforcement).
      const result = m.method === "workspace/configuration" ? (m.params?.items ?? []).map((item) => settingsFor(item)) : null;
      this.write(connection, { jsonrpc: "2.0", id: m.id, result });
    }
    // Notifications (logs, diagnostics) are not needed by a reader.
  }

  private request(connection: Connection, method: string, params: unknown, timeoutMs = this.options.requestTimeoutMs ?? 15_000): Promise<unknown> {
    const id = connection.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        connection.pending.delete(id);
        reject(new CodeIntelError(`The language server did not answer "${method}" in time.`));
      }, timeoutMs);
      connection.pending.set(id, { resolve, reject, timer });
      this.write(connection, { jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
    });
  }

  private notify(connection: Connection, method: string, params: unknown): void {
    this.write(connection, { jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });
  }

  private write(connection: Connection, message: unknown): void {
    const stdin = connection.child.stdin;
    if (stdin && !stdin.destroyed && connection.child.exitCode === null) stdin.write(encodeLspMessage(message));
  }
}

/**
 * The settings the language server asks its client for, by section. It asks
 * for "js/ts", "typescript", "javascript" and "editor". Both spellings of the
 * switch are given: the current one and the one older servers read.
 */
export function settingsFor(item: unknown): unknown {
  const section = typeof item === "object" && item !== null ? (item as { section?: unknown }).section : undefined;
  if (section === "js/ts" || section === "typescript" || section === "javascript") {
    return { tsserver: { automaticTypeAcquisition: { enabled: false } }, disableAutomaticTypeAcquisition: true };
  }
  return null;
}

// ---- conversions between LSP (0-based) and the reader (1-based) -----------------

function toLsp(at: CodePosition): { line: number; character: number } {
  return { line: at.line - 1, character: at.column - 1 };
}

function fromLsp(position: { line: number; character: number }): CodePosition {
  return { line: position.line + 1, column: position.character + 1 };
}

function toLocations(result: Location | ReadonlyArray<Location | LocationLink> | null | undefined): CodeLocation[] {
  const list = result == null ? [] : Array.isArray(result) ? result : [result as Location];
  const locations: CodeLocation[] = [];
  for (const entry of list as ReadonlyArray<Location | LocationLink>) {
    const uri = "targetUri" in entry ? entry.targetUri : entry.uri;
    const range: Range = "targetUri" in entry ? entry.targetSelectionRange : entry.range;
    if (!uri.startsWith("file:")) continue; // nothing else can be opened in the reader
    const start = fromLsp(range.start);
    const end = fromLsp(range.end);
    locations.push({ path: fileURLToPath(uri), ...start, endLine: end.line, endColumn: end.column });
  }
  return locations;
}
