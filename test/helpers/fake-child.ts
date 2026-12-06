/**
 * A stand-in for the Pi child process: real streams, scripted behaviour.
 * Lets transport and host tests run offline, fast and deterministically.
 */
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { FOLDERS_FILE_ENV } from "../../src/pi-extension/folder-list.ts";
import { contextFileFor } from "../../src/pi-extension/prompt-context.ts";
import { createJsonlFramer } from "../../src/server/transport/jsonl.ts";
import type { ChildLike, SpawnFn } from "../../src/server/transport/pi-process.ts";

export type Command = { id?: string; type: string; [key: string]: unknown };

export class FakeChild extends EventEmitter implements ChildLike {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  /** Every command the code under test wrote to stdin, in order. */
  readonly received: Command[] = [];
  readonly signals: string[] = [];
  /**
   * Each prompt as Pi's model would get it: the note the server left for the gate's context hook
   * (`prompt-context.ts`) and then what was typed, written the way older sessions kept it
   * (note, blank line, message), so `parsePromptNotes` reads both. Plain text when there was no note.
   */
  readonly told: string[] = [];
  /** Where the server leaves that note; set from the environment Pi was started with. */
  contextFile: string | undefined;
  /** Called for each command; tests set this to script replies. */
  onCommand: (command: Command) => void = () => {};
  /** When true (default), closing stdin makes the process exit, like Pi does. */
  exitOnStdinEnd = true;
  /** Signals that make the process exit. */
  dieOn: string[] = ["SIGTERM", "SIGKILL"];
  private exited = false;

  constructor() {
    super();
    const framer = createJsonlFramer({
      onLine: (line) => {
        const command = JSON.parse(line) as Command;
        this.received.push(command);
        if (command.type === "prompt") this.told.push(this.asTold(String(command["message"])));
        this.onCommand(command);
      },
    });
    this.stdin.on("data", (chunk: Buffer) => framer.push(chunk));
    this.stdin.on("end", () => {
      if (this.exitOnStdinEnd) this.exit(0, null);
    });
  }

  private asTold(message: string): string {
    if (this.contextFile === undefined) return message;
    try {
      const note = (JSON.parse(readFileSync(this.contextFile, "utf8")) as { text?: unknown }).text;
      return typeof note === "string" && note !== "" ? (message === "" ? note : `${note}\n\n${message}`) : message;
    } catch {
      return message;
    }
  }

  /** Write one record to stdout as Pi would. */
  emitRecord(record: unknown): void {
    this.stdout.write(`${JSON.stringify(record)}\n`);
  }

  /** Announce the permission gate, as the real extension does when a session starts. */
  announceGate(): void {
    this.emitRecord({ type: "extension_ui_request", id: "gate", method: "setStatus", statusKey: "pi-desk/gate", statusText: "ready/1" });
  }

  emitRaw(text: string): void {
    this.stdout.write(text);
  }

  /** Reply to a command successfully. */
  ok(command: Command, data?: unknown): void {
    this.emitRecord({ id: command.id, type: "response", command: command.type, success: true, ...(data === undefined ? {} : { data }) });
  }

  fail(command: Command, error: string): void {
    this.emitRecord({ id: command.id, type: "response", command: command.type, success: false, error });
  }

  exit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return;
    this.exited = true;
    this.stdout.end();
    this.stderr.end();
    this.emit("exit", code, signal);
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    this.signals.push(signal);
    if (this.dieOn.includes(signal)) this.exit(null, signal);
    return true;
  }
}

/** A spawn function that hands out FakeChild instances and remembers them. */
export function fakeSpawner(configure: (child: FakeChild, index: number) => void = () => {}) {
  const children: FakeChild[] = [];
  const calls: Array<{ command: string; args: readonly string[]; cwd: string; env: NodeJS.ProcessEnv }> = [];
  const spawn: SpawnFn = (command, args, options) => {
    const child = new FakeChild();
    const folders = options.env[FOLDERS_FILE_ENV];
    if (folders !== undefined && folders !== "") child.contextFile = contextFileFor(folders);
    configure(child, children.length);
    children.push(child);
    calls.push({ command, args, cwd: options.cwd, env: options.env });
    return child;
  };
  return { spawn, children, calls };
}

/** Let pending stream callbacks and promise continuations run. */
export async function flush(times = 5): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** Wait until `test` is true, failing after `timeoutMs`. */
export async function until(test: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (!test()) {
    if (Date.now() - start > timeoutMs) throw new Error("until(): condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
