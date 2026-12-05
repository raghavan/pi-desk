/**
 * Starts the Pi Desk server as a child process of the app and waits until it
 * says it is listening. No Electron imports: this is ordinary Node code.
 *
 * Why a separate process rather than running the server inside the app: the
 * server then runs exactly as it does under `npm start` and in the tests, a
 * crash in it cannot take the window down, and the app's own process stays
 * small enough to read in one sitting.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import type { ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { helperBinary } from "./guards.ts";
import { isToParent } from "../server/parent-link.ts";

const SERVER_ENTRY = fileURLToPath(new URL("../server/main.ts", import.meta.url));

export interface ServerOptions {
  projectDir: string;
  /**
   * The binary to run the server with. A real `node` when the launcher gave us
   * one. Otherwise the app's own helper program in its plain-Node mode
   * (`ELECTRON_RUN_AS_NODE`), so the app works without Node installed. The
   * server starts Pi with whatever it runs on itself, so this choice is also
   * what Pi runs on. It must not be the app's main program: see `helperBinary`.
   */
  node?: string | undefined;
  demo?: boolean;
  /** Start with a new session instead of reopening the last one. */
  fresh?: boolean;
  /** `projectDir` is Pi Desk's own folder for conversations that have no project. */
  noFolder?: boolean;
  /** Where the server keeps what it remembers between runs. */
  stateDir?: string;
  /** The page asked for the folder dialog ("Add folder"). */
  onChooseFolder?: (purpose?: string) => void;
  /** Receives everything the server prints (for the log file). */
  onOutput?: (text: string) => void;
  startupTimeoutMs?: number;
}

export interface RunningServer {
  /** Address to open, including the one-time access token. */
  url: string;
  projectDir: string;
  /** The server's process id (the agent and the language server are its children). */
  pid: number | null;
  /** Pass on a folder the user chose in the app's dialog, with what the server said it was for. */
  addFolder(path: string, purpose?: string): void;
  /** Resolves when the process has gone, however that happened. */
  exited: Promise<{ code: number | null; signal: string | null }>;
  /** Ask it to shut down (it stops Pi first), and force it if it does not. */
  stop(): Promise<void>;
}

/** Thrown when the server could not start. `message` is safe to show to the user. */
export class ServerStartError extends Error {
  override readonly name = "ServerStartError";
}

/** The Node inside this app: the helper program where there is one (any real app bundle), else the main program. */
function ownNode(): string {
  const helper = helperBinary(process.execPath);
  return helper !== null && existsSync(helper) ? helper : process.execPath;
}

export function startServer(options: ServerOptions): Promise<RunningServer> {
  const viaElectron = options.node === undefined;
  const child: ChildProcess = spawn(
    options.node ?? ownNode(),
    [SERVER_ENTRY, "--project", options.projectDir, "--port", "0", ...(options.demo ? ["--demo"] : []), ...(options.fresh ? ["--new"] : []), ...(options.noFolder ? ["--without-folder"] : [])],
    {
      cwd: options.projectDir,
      env: { ...process.env, ...(viaElectron ? { ELECTRON_RUN_AS_NODE: "1" } : {}), ...(options.stateDir !== undefined ? { PI_DESK_STATE_DIR: options.stateDir } : {}) },
      // The fourth channel is Node's message pipe: it gives the child `process.send`.
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    },
  );

  let outputTail = "";
  const onData = (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    outputTail = (outputTail + text).slice(-2000);
    options.onOutput?.(text);
  };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);

  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.once("error", () => resolve({ code: null, signal: null }));
  });

  const stop = async (): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    const gone = await Promise.race([exited.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 5000).unref())]);
    if (!gone) child.kill("SIGKILL");
    await exited;
  };

  return new Promise<RunningServer>((resolve, reject) => {
    let settled = false;
    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void stop();
      reject(new ServerStartError(message));
    };
    const timer = setTimeout(() => fail("The Pi Desk server did not start in time."), options.startupTimeoutMs ?? 30_000);

    child.once("error", (err) => fail(`Could not start the Pi Desk server: ${err.message}`));
    child.on("message", (message: unknown) => {
      if (!isToParent(message)) return;
      if (message.type === "failed") return fail(message.message);
      if (message.type === "choose-folder") return void options.onChooseFolder?.(message.purpose);
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const addFolder = (path: string, purpose?: string) => void (child.connected && child.send({ type: "add-folder", path, ...(purpose !== undefined ? { purpose } : {}) }));
      resolve({ url: message.url, projectDir: message.projectDir, pid: child.pid ?? null, addFolder, exited, stop });
    });
    // Exited before saying "ready": its last words are the best explanation there is.
    void exited.then(({ code }) => fail(outputTail.trim().split("\n").at(-1) || `The Pi Desk server exited with code ${code}.`));
  });
}
