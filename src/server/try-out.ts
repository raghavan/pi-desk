/**
 * Try work before it is merged: run the `try` script of the checkout it is in.
 *
 * What to run is the project's to say (`"try"` in its package.json), so Pi Desk
 * guesses nothing, and a project without one has no button. It runs only when
 * you press it, as if you had typed `npm run try` there: not in the sandbox
 * Pi's commands run in. One runs per checkout; pressing it again starts afresh.
 * All of them end with Pi Desk.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../shared/is-record.ts";

/** Still running after this long, it started. One that ends badly sooner did not. */
const STARTED_MS = 5_000;
/** How long one gets to close before it is made to. */
const CLOSE_MS = 3_000;

export function hasTryScript(folder: string): boolean {
  try {
    const manifest: unknown = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"));
    const scripts = isRecord(manifest) ? manifest["scripts"] : undefined;
    return isRecord(scripts) && typeof scripts["try"] === "string" && scripts["try"].trim() !== "";
  } catch {
    return false;
  }
}

/** What the script starts with: yours, without what is about this Pi Desk and not about the one being tried. */
export function tryEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith("PI_DESK_") && name !== "ELECTRON_RUN_AS_NODE"));
}

/** Is anything of a process group still there? */
function groupRuns(group: number): boolean {
  try {
    process.kill(-group, 0);
    return true;
  } catch {
    return false;
  }
}

export class TryOuts {
  /** By checkout: the process group of what it started. It can outlive `npm`, when the script puts something in the background. */
  private readonly running = new Map<string, number>();
  /** By checkout: the last start, as far as launching it. The next waits for it, so two presses never leave two running. */
  private readonly launches = new Map<string, Promise<unknown>>();
  private readonly startedMs: number;
  private stopped = false;

  constructor(startedMs = STARTED_MS) {
    this.startedMs = startedMs;
  }

  /** Resolves once it runs (or has already ended well); throws with the last thing it printed when it failed. */
  async start(folder: string): Promise<void> {
    const launch = (this.launches.get(folder) ?? Promise.resolve()).then(async () => {
      await this.close(folder);
      return this.stopped ? null : this.launch(folder);
    });
    this.launches.set(folder, launch);
    await (await launch)?.started;
  }

  private launch(folder: string): { started: Promise<void> } {
    // A group of its own, so that what the script starts ends with it.
    const child = spawn("npm", ["run", "--silent", "try"], { cwd: folder, env: tryEnv(), detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const group = child.pid;
    if (group !== undefined) {
      this.running.set(folder, group);
      // Forgotten once all of it has ended: the number may then become another program's.
      const watch = setInterval(() => {
        if (groupRuns(group)) return;
        clearInterval(watch);
        if (this.running.get(folder) === group) this.running.delete(folder);
      }, 1_000);
      watch.unref();
    }
    let output = "";
    const keep = (chunk: Buffer) => void (output = (output + chunk.toString("utf8")).slice(-2000));
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const started = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, this.startedMs);
      const ended = (problem: string | null) => {
        clearTimeout(timer);
        if (problem === null) resolve();
        else reject(new Error(problem));
      };
      child.once("error", (err) => ended(`Could not run the try script: ${err.message}`));
      child.once("close", (code) => ended(code === 0 || code === null ? null : `The try script failed: ${output.trim().split("\n").at(-1) || `exit code ${code}`}`));
    });
    return { started };
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.all([...this.running.keys()].map((folder) => this.close(folder)));
  }

  private async close(folder: string): Promise<void> {
    const group = this.running.get(folder);
    if (group === undefined) return;
    const signal = (name: NodeJS.Signals) => {
      try {
        process.kill(-group, name);
      } catch {
        // it ended meanwhile
      }
    };
    signal("SIGTERM");
    const asked = Date.now();
    let made = false;
    while (groupRuns(group) && Date.now() - asked < 2 * CLOSE_MS) {
      if (!made && Date.now() - asked > CLOSE_MS) {
        made = true;
        signal("SIGKILL");
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (this.running.get(folder) === group) this.running.delete(folder);
  }
}
