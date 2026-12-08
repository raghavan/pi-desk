/**
 * Run the Mac app's self-check and print the result.
 *
 *   npm run app:check
 *
 * Starts the real app (hidden: no window, no Dock icon) on a temp folder with
 * the recorded demo as its agent, lets it try the things it must not allow,
 * and reads back its report. No model is called.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
// Under plain Node, the `electron` package's export is the path of its binary.
import electronBinary from "electron";

export interface AppCheckResult {
  checks: Array<{ name: string; ok: boolean; detail: string }>;
  exitCode: number | null;
  screenshot: string | null;
  output: string;
}

/**
 * @param bundle Check the built `Pi Desk.app` (what the `pi-desk` command opens) instead of
 *               running the source through the Electron binary. `npm run app:check -- --bundle`.
 * @param realPi Start the real Pi instead of the recording. `npm run app:check -- --real-pi`.
 * @param noProject Start the app with no project folder, as from the Dock or Finder. `-- --no-project`.
 * @param fromDock Start the app the way the Dock does, without naming a Node to run the server with. `-- --from-dock`.
 * @param release Check the app people download (`npm run app:release` first). It is copied out of the
 *                repository and started as from the Dock, so it can only use what it carries. `-- --release`.
 */
export function runAppCheck(options: { bundle?: boolean; release?: boolean; realPi?: boolean; fromDock?: boolean; noProject?: boolean; timeoutMs?: number; onSpawn?: (pid: number) => void } = {}): Promise<AppCheckResult> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-desk-app-check-")));
  let releaseBinary: string | null = null;
  if (options.release) {
    const built = fileURLToPath(new URL("../dist/release/Pi Desk.app", import.meta.url));
    if (!existsSync(built)) throw new Error('No release build. Run "npm run app:release" first.');
    // `cp -R` keeps the symlinks inside the bundle, which the signature covers.
    const copy = join(dir, "Pi Desk.app");
    const copied = spawnSync("cp", ["-R", built, copy]);
    if (copied.status !== 0) throw new Error(`Could not copy the release app: ${copied.stderr.toString()}`);
    releaseBinary = join(copy, "Contents", "MacOS", "Electron");
  }
  const project = join(dir, "project");
  mkdirSync(join(project, "src"), { recursive: true });
  // Two small files for the reader check: one declares, the other uses.
  writeFileSync(join(project, "src", "greet.ts"), "/** Says hello. */\nexport const DEFAULT = \"world\";\nexport function greet(name: string = DEFAULT): string {\n  return `Hello, ${name}!`;\n}\n");
  writeFileSync(join(project, "src", "main.ts"), 'import { greet } from "./greet.ts";\n\nconsole.log(greet("Pi"));\n');
  const report = join(dir, "report.json");
  const main = fileURLToPath(new URL("../src/app/main.ts", import.meta.url));
  // `realPi` starts the real agent instead of the recording (no prompt is sent, so no model call).
  // `fromDock` leaves out `--node`, as when the app is opened from the Dock or Finder rather than by the `pi-desk` command.
  // `noProject` names no folder at all: the app must open a conversation without one, and without asking.
  const flags = [...(options.noProject ? [] : ["--project", project]), ...(options.fromDock || options.release ? [] : ["--node", process.execPath]), ...(options.realPi ? [] : ["--demo"]), "--self-check", report];
  const [binary, args] = releaseBinary
    ? [releaseBinary, flags]
    : options.bundle
    ? [fileURLToPath(new URL("../dist/mac/Pi Desk.app/Contents/MacOS/Electron", import.meta.url)), flags]
    : [electronBinary as unknown as string, [main, ...flags]];

  const child = spawn(binary, args, {
    cwd: dir,
    // The app must start as an app, even if this script was itself started from one.
    // Sessions go to the temp folder too, so a `--real-pi` run leaves nothing in your Pi session store.
    // So does everything Pi Desk itself remembers (added folders, the folder for conversations without a project).
    env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined, PI_CODING_AGENT_SESSION_DIR: join(dir, "sessions"), PI_DESK_STATE_DIR: join(dir, "state") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (child.pid !== undefined) options.onSpawn?.(child.pid);
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs ?? 60_000);

  return new Promise((resolve) => {
    child.on("exit", (exitCode) => {
      clearTimeout(timer);
      const checks = existsSync(report) ? (JSON.parse(readFileSync(report, "utf8")) as AppCheckResult["checks"]) : [];
      const screenshot = join(dir, "report.png");
      resolve({ checks, exitCode, screenshot: existsSync(screenshot) ? screenshot : null, output });
    });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = await runAppCheck({ bundle: process.argv.includes("--bundle"), release: process.argv.includes("--release"), realPi: process.argv.includes("--real-pi"), fromDock: process.argv.includes("--from-dock"), noProject: process.argv.includes("--no-project") });
  for (const check of result.checks) console.log(`${check.ok ? "PASS" : "FAIL"}  ${check.name}  — ${check.detail}`);
  if (result.checks.length === 0) console.log(`FAIL  the app did not produce a report (exit code ${result.exitCode})\n${result.output.slice(-1500)}`);
  if (result.screenshot) console.log(`screenshot: ${result.screenshot}`);
  process.exitCode = result.exitCode === 0 && result.checks.length > 0 ? 0 : 1;
}
