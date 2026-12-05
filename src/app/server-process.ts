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
import type { ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isToParent } from "../server/parent-link.ts";

const SERVER_ENTRY = fileURLToPath(new URL("../server/main.ts", import.meta.url));

export interface ServerOptions {
  projectDir: string;
  /**
   * The binary to run the server with. A real `node` when the launcher gave us
   * one. Otherwise the app's own binary in its plain-Node mode
   * (`ELECTRON_RUN_AS_NODE`), so the app works without Node installed.
   */
  node?: string | undefined;
  demo?: boolean;
  /** Start with a new session instead of reopening the last one. */
  fresh?: boolean;
  /** Receives everything the server prints (for the log file). */
  onOutput?: (text: string) => void;
  startupTimeoutMs?: number;
}

export interface RunningServer {
  /** Address to open, including the one-time access token. */
  url: string;
  projectDir: string;
  /** Resolves when the process has gone, however that happened. */
  exited: Promise<{ code: number | null; signal: string | null }>;
  /** Ask it to shut down (it stops Pi first), and force it if it does not. */
  stop(): Promise<void>;
}

/** Thrown when the server could not start. `message` is safe to show to the user. */
export class ServerStartError extends Error {
  override readonly name = "ServerStartError";
}

export function startServer(options: ServerOptions): Promise<RunningServer> {
  const viaElectron = options.node === undefined;
  const child: ChildProcess = spawn(
    options.node ?? process.execPath,
    [SERVER_ENTRY, "--project", options.projectDir, "--port", "0", ...(options.demo ? ["--demo"] : []), ...(options.fresh ? ["--new"] : [])],
    {
      cwd: options.projectDir,
      env: { ...process.env, ...(viaElectron ? { ELECTRON_RUN_AS_NODE: "1" } : {}) },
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
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ url: message.url, projectDir: message.projectDir, exited, stop });
    });
    // Exited before saying "ready": its last words are the best explanation there is.
    void exited.then(({ code }) => fail(outputTail.trim().split("\n").at(-1) || `The Pi Desk server exited with code ${code}.`));
  });
}
