/**
 * Transport: owns one `pi --mode rpc` child process and nothing else.
 *
 * Responsibilities
 *  - spawn the process and frame its stdout into validated `PiRecord`s
 *  - correlate each command with its `response` by id (commands are async on
 *    Pi's side, so order is not guaranteed — the docs say to match on id)
 *  - time out commands that never get a reply
 *  - notice when the process dies, for any reason, and fail pending work
 *
 * It knows nothing about sessions, browsers or UI state. Java analogy: this is
 * the JDBC driver's socket layer — it speaks the wire protocol and reports
 * "connection lost"; pooling and retries are someone else's job.
 */
import { spawn as nodeSpawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { parsePiLine } from "../../shared/pi-records.ts";
import type { PiRecord, RpcCommand, RpcExtensionUIResponse, RpcResponse } from "../../shared/pi-records.ts";
import { DEFAULT_MAX_LINE_CHARS, createJsonlFramer, serializeJsonLine } from "./jsonl.ts";

/** The subset of `ChildProcess` we use. Tests substitute a fake. */
export interface ChildLike {
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
}

export type SpawnFn = (command: string, args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => ChildLike;

export interface PiProcessOptions {
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  spawn?: SpawnFn;
  /** How long a command may wait for its `response`. */
  defaultTimeoutMs?: number;
  /** How long `stop()` waits after SIGTERM before SIGKILL. Also the wait after stdin EOF, unless `exitGraceMs` is given. */
  shutdownGraceMs?: number;
  /**
   * How long `stop()` waits after closing stdin before sending SIGTERM. Pi then finishes and saves the
   * session on its own, which can take longer than a signal step. Default 10 s, or `shutdownGraceMs` when only
   * that is given (tests).
   */
  exitGraceMs?: number;
  /** How much of stderr to keep for crash reports. */
  stderrTailChars?: number;
  /** The largest record read from Pi; a larger one is dropped and reported as malformed (`OVERSIZED_RECORD`). Tests lower it. */
  maxRecordChars?: number;
}

export interface PiExitInfo {
  code: number | null;
  signal: string | null;
  /** True when we asked for the shutdown via `stop()`. */
  expected: boolean;
  /** Last part of stderr. Diagnostics only — never parsed as protocol data. */
  stderrTail: string;
  /** Set when the process could not be started at all. */
  spawnError?: string;
}

export interface PiProcessHandlers {
  /** Every record except responses that were matched to a pending command. */
  onRecord(record: PiRecord): void;
  /** Called exactly once, when the process is gone. */
  onExit(info: PiExitInfo): void;
}

// ---- typed commands -------------------------------------------------------

/** `Omit` that keeps a union a union (plain `Omit` would merge the members). */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** A command as callers write it: the transport adds the `id`. */
export type PiCommand = DistributiveOmit<RpcCommand, "id">;

type SuccessResponse<T extends RpcCommand["type"]> = Extract<RpcResponse, { command: T; success: true }>;

/** The `data` payload Pi returns for command type `T` (or `undefined` if it has none). */
export type PiResponseData<T extends RpcCommand["type"]> = SuccessResponse<T> extends { data: infer D } ? D : undefined;

// ---- errors ---------------------------------------------------------------

/** Pi answered `success: false`. */
export class PiCommandError extends Error {
  override readonly name = "PiCommandError";
  readonly command: string;
  constructor(command: string, message: string) {
    super(message);
    this.command = command;
  }
}

/** No response arrived in time. The command may still take effect later. */
export class PiTimeoutError extends Error {
  override readonly name = "PiTimeoutError";
  constructor(command: string, timeoutMs: number) {
    super(`Pi did not answer "${command}" within ${timeoutMs} ms`);
  }
}

/** The process is not running (never started, crashed, or stopped). */
export class PiProcessGoneError extends Error {
  override readonly name = "PiProcessGoneError";
  constructor(detail: string) {
    super(`Pi process is not running: ${detail}`);
  }
}

// ---- implementation -------------------------------------------------------

interface Pending {
  command: string;
  resolve(data: unknown): void;
  reject(err: Error): void;
  timer: NodeJS.Timeout;
}

/** How the report of a record that was too large to read begins (a "malformed" record's `reason`). */
export const OVERSIZED_RECORD = "record exceeded the size limit";

/** After 'exit', how long to wait for stdout to finish before giving up on it. */
const STDOUT_DRAIN_CAP_MS = 500;

const defaultSpawn: SpawnFn = (command, args, options) =>
  nodeSpawn(command, [...args], { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] });

export class PiProcess {
  private readonly options: Required<Omit<PiProcessOptions, "spawn">> & { spawn: SpawnFn };
  private readonly handlers: PiProcessHandlers;
  private readonly pending = new Map<string, Pending>();
  private child: ChildLike | null = null;
  private state: "idle" | "running" | "exited" = "idle";
  private stopRequested = false;
  private nextId = 1;
  private stderrTail = "";
  /** Writes are chained so records never interleave and backpressure is honoured. */
  private writeChain: Promise<void> = Promise.resolve();
  private exitWaiters: Array<() => void> = [];

  constructor(options: PiProcessOptions, handlers: PiProcessHandlers) {
    this.options = {
      spawn: defaultSpawn,
      defaultTimeoutMs: 30_000,
      shutdownGraceMs: 3_000,
      stderrTailChars: 8_000,
      maxRecordChars: DEFAULT_MAX_LINE_CHARS,
      ...options,
      exitGraceMs: options.exitGraceMs ?? options.shutdownGraceMs ?? 10_000,
    };
    this.handlers = handlers;
  }

  get isRunning(): boolean {
    return this.state === "running";
  }

  /** Start the child process. Failures are reported through `onExit`, never thrown. */
  start(): void {
    if (this.state !== "idle") throw new Error("PiProcess.start() may only be called once");
    this.state = "running";

    let child: ChildLike;
    try {
      child = this.options.spawn(this.options.command, this.options.args, {
        cwd: this.options.cwd,
        env: this.options.env,
      });
    } catch (err) {
      this.finish({ code: null, signal: null, spawnError: (err as Error).message });
      return;
    }
    this.child = child;

    const framer = createJsonlFramer({
      maxLineChars: this.options.maxRecordChars,
      onLine: (line) => {
        if (line.trim() !== "") this.dispatch(parsePiLine(line));
      },
      onOverflow: (chars) =>
        this.dispatch({ kind: "malformed", reason: `${OVERSIZED_RECORD} (${chars} chars dropped)`, sample: "" }),
    });

    // 'exit' can fire before the last stdout bytes are read. To deliver every
    // record before reporting the death, we finish on whichever comes last:
    // stdout 'end', or a short cap after 'exit' (a grandchild could hold the
    // pipe open forever).
    let stdoutEnded = child.stdout === null;
    let exitResult: { code: number | null; signal: string | null } | null = null;

    child.stdout?.on("data", (chunk: Buffer) => framer.push(chunk));
    child.stdout?.on("end", () => {
      const rest = framer.end();
      if (rest.trim() !== "") {
        this.dispatch({ kind: "malformed", reason: "stream ended in the middle of a record", sample: rest.slice(0, 200) });
      }
      stdoutEnded = true;
      if (exitResult) this.finish(exitResult);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-this.options.stderrTailChars);
    });
    // Without a listener, an EPIPE on stdin would crash the whole server.
    // The 'exit' handler is the single place that reports the process dying.
    child.stdin?.on("error", () => {});
    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});

    child.on("error", (err) => this.finish({ code: null, signal: null, spawnError: err.message }));
    child.on("exit", (code, signal) => {
      exitResult = { code, signal };
      if (stdoutEnded) this.finish(exitResult);
      else setTimeout(() => this.finish({ code, signal }), STDOUT_DRAIN_CAP_MS).unref();
    });
  }

  /**
   * Send one command and wait for its response.
   * Resolves with the response `data`; rejects with `PiCommandError`,
   * `PiTimeoutError` or `PiProcessGoneError`.
   */
  request<C extends PiCommand>(command: C, options: { timeoutMs?: number } = {}): Promise<PiResponseData<C["type"]>> {
    if (this.state !== "running") {
      return Promise.reject(new PiProcessGoneError(this.state === "idle" ? "not started" : "process exited"));
    }
    const id = `req-${this.nextId++}`;
    const timeoutMs = options.timeoutMs ?? this.options.defaultTimeoutMs;

    return new Promise<PiResponseData<C["type"]>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new PiTimeoutError(command.type, timeoutMs));
      }, timeoutMs);
      this.pending.set(id, {
        command: command.type,
        resolve: resolve as (data: unknown) => void,
        reject,
        timer,
      });
      this.write({ ...command, id });
    });
  }

  /** Answer an extension dialog. These have no `response` of their own. */
  sendUiResponse(response: RpcExtensionUIResponse): void {
    if (this.state === "running") this.write(response);
  }

  /**
   * Orderly shutdown, escalating only if Pi does not comply:
   * close stdin (Pi's documented shutdown request) → SIGTERM → SIGKILL.
   * Pi's guidance: it "waits for pending work to finish before exiting, so give it time to exit before
   * killing it". The first step therefore waits longest; a Pi that is idle exits at once.
   */
  async stop(): Promise<void> {
    if (this.state !== "running") return;
    this.stopRequested = true;
    const exited = new Promise<void>((resolve) => this.exitWaiters.push(resolve));
    const grace = this.options.shutdownGraceMs;
    const within = (ms: number) =>
      Promise.race([exited.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms).unref())]);

    this.child?.stdin?.end();
    if (await within(this.options.exitGraceMs)) return;
    this.child?.kill("SIGTERM");
    if (await within(grace)) return;
    this.child?.kill("SIGKILL");
    await exited;
  }

  // ---- internals ----------------------------------------------------------

  private write(record: unknown): void {
    const stdin = this.child?.stdin;
    if (!stdin) return;
    const line = serializeJsonLine(record);
    this.writeChain = this.writeChain.then(
      () =>
        new Promise<void>((resolve) => {
          if (this.state !== "running" || stdin.destroyed || stdin.writableEnded) return resolve();
          // `write` returns false when the pipe buffer is full: wait for 'drain'
          // before sending more, instead of buffering without bound.
          if (stdin.write(line)) resolve();
          else stdin.once("drain", resolve);
        }),
    );
  }

  private dispatch(record: PiRecord): void {
    if (record.kind === "response" && record.response.id !== undefined) {
      const pending = this.pending.get(record.response.id);
      if (pending) {
        this.pending.delete(record.response.id);
        clearTimeout(pending.timer);
        if (record.response.success) {
          pending.resolve("data" in record.response ? record.response.data : undefined);
        } else {
          pending.reject(new PiCommandError(pending.command, record.response.error));
        }
        return;
      }
      // A response nobody is waiting for (e.g. it arrived after its timeout)
      // falls through so the host can log it.
    }
    try {
      this.handlers.onRecord(record);
    } catch (err) {
      // A bug in a consumer must not stop us reading stdout: if we stop
      // reading, the pipe fills up and Pi stalls.
      console.error("[pi-process] record handler threw:", err);
    }
  }

  private finish(result: { code: number | null; signal: string | null; spawnError?: string }): void {
    if (this.state === "exited") return;
    this.state = "exited";

    const gone = new PiProcessGoneError(
      result.spawnError ?? `exited with ${result.signal ? `signal ${result.signal}` : `code ${result.code}`}`,
    );
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(gone);
    }
    this.pending.clear();

    const info: PiExitInfo = {
      code: result.code,
      signal: result.signal,
      expected: this.stopRequested,
      stderrTail: this.stderrTail,
      ...(result.spawnError !== undefined ? { spawnError: result.spawnError } : {}),
    };
    try {
      this.handlers.onExit(info);
    } catch (err) {
      console.error("[pi-process] exit handler threw:", err);
    }
    for (const resolve of this.exitWaiters) resolve();
    this.exitWaiters = [];
  }
}
