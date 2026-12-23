/**
 * Run from this repository (`dist/mac/Pi Desk.app`, which the `pi-desk` command builds),
 * the app runs whatever the folder holds: the app and the server straight from `src/`,
 * the page from `dist/client`. Two things can lag behind the code there: the installed
 * packages (after `package-lock.json` changed) and the built page (after `src/client` or
 * `src/shared` changed). At every start the app brings both up to date, so that after
 * work is merged into the branch checked out, View → Restart Pi Desk is all it takes
 * to run it.
 *
 * The downloaded app carries its own built code and no Vite: nothing to do there.
 * No Electron imports: ordinary Node code, tested directly.
 */
import { spawn } from "node:child_process";
import { existsSync, lstatSync, readdirSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";

export type Step = "packages" | "ui";

const VITE = ["node_modules", "vite", "bin", "vite.js"];
/** What the built page is made from. */
const UI_INPUTS = ["src/client", "src/shared", "vite.config.ts"];
/** npm writes this on every install; its time says when the packages were last installed. */
const INSTALLED = ["node_modules", ".package-lock.json"];
const BUILT = ["dist", "client", "index.html"];

/** Is `root` a source checkout of Pi Desk (as opposed to a downloaded app's own copy)? */
export function isSourceCheckout(root: string): boolean {
  return existsSync(join(root, ".git")) && existsSync(join(root, ...VITE));
}

/** Newest modification time of a file, or of anything under a folder. 0 when it is not there. */
export function newest(path: string): number {
  if (!existsSync(path)) return 0;
  const stat = statSync(path);
  if (!stat.isDirectory()) return stat.mtimeMs;
  let latest = 0;
  for (const entry of readdirSync(path)) latest = Math.max(latest, newest(join(path, entry)));
  return latest;
}

/** A worktree has the main checkout's packages, linked in. Installing there would change them under the app that runs from it. */
function sharesPackages(root: string): boolean {
  return lstatSync(join(root, "node_modules"), { throwIfNoEntry: false })?.isSymbolicLink() === true;
}

/** What is out of date in `root`, in the order it must be done. */
export function staleSteps(root: string): Step[] {
  const steps: Step[] = [];
  if (!sharesPackages(root) && newest(join(root, "package-lock.json")) > newest(join(root, ...INSTALLED))) steps.push("packages");
  const built = newest(join(root, ...BUILT));
  if (built === 0 || Math.max(...UI_INPUTS.map((input) => newest(join(root, input)))) > built) steps.push("ui");
  return steps;
}

export const STEP_LABEL: Record<Step, string> = { packages: "Installing packages…", ui: "Building the Pi Desk UI…" };

export interface StepResult {
  ok: boolean;
  /** What the step printed, for the log and, when it failed, the error dialog. */
  output: string;
}

/**
 * Do one step in `root`. `node` runs Vite; `asElectronNode` says it is the app's own
 * helper, which runs as plain Node only with ELECTRON_RUN_AS_NODE set.
 */
export function runStep(step: Step, root: string, node: string, asElectronNode: boolean): Promise<StepResult> {
  const { ELECTRON_RUN_AS_NODE: _unused, ...env } = process.env;
  const [command, args, childEnv] =
    step === "packages"
      ? (["npm", ["install", "--no-audit", "--no-fund"], env] as const)
      : ([node, [join(root, ...VITE), "build", "--logLevel", "warn"], asElectronNode ? { ...env, ELECTRON_RUN_AS_NODE: "1" } : env] as const);
  return new Promise((resolve) => {
    let output = "";
    const child = spawn(command, [...args], { cwd: root, env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.on("error", (err) => resolve({ ok: false, output: `${output}${err.message}\n` }));
    child.on("close", (code) => {
      // npm leaves its own record alone when nothing changed; mark the install so it is not repeated at every start.
      if (code === 0 && step === "packages" && existsSync(join(root, ...INSTALLED))) {
        const now = new Date();
        utimesSync(join(root, ...INSTALLED), now, now);
      }
      resolve({ ok: code === 0, output });
    });
  });
}

/** The arguments to start again with: the same ones, except that a restart reopens the thread you were on. */
export function relaunchArgs(argv: readonly string[]): string[] {
  return argv.filter((arg) => arg !== "--new");
}
