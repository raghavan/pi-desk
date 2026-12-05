/**
 * Where Pi lives and how we start it. All launch policy is in this one file.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ALLOWED_TOOLS } from "../pi-extension/policy.ts";

export interface PiLaunch {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

export interface PiLaunchOptions {
  /** Do not write a session file (used for throwaway runs and tests). */
  ephemeral: boolean;
  /** Resume this session file instead of starting a new session. */
  resumeSessionFile?: string;
  /** With no file to resume: continue the project's most recent session (Pi's `--continue`) rather than start an empty one. */
  continueLast?: boolean;
}

const PERMISSION_GATE = fileURLToPath(new URL("../pi-extension/permission-gate.ts", import.meta.url));

/**
 * What stands between the model and your machine. Three independent layers:
 *  1. `--tools` offers the model only the tools the policy knows; `--no-mcp`
 *     keeps MCP servers and their tools out entirely.
 *  2. `--no-extensions` loads no extension but ours. An extension runs with
 *     full rights inside Pi and could switch tools back on or answer for you,
 *     so none is loaded that this app did not put there.
 *  3. The permission gate (passed explicitly, which `--no-extensions` still
 *     honours) checks every tool call before it runs: project folder only,
 *     and your permission before a file change or a command.
 */
function safetyArgs(): string[] {
  return ["--tools", ALLOWED_TOOLS.join(","), "--no-mcp", "--no-extensions", "--extension", PERMISSION_GATE];
}

/** Path of the `pi` CLI inside the locally installed, version-pinned package. */
export function resolvePiCli(): string {
  const entry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
  const packageRoot = dirname(dirname(entry)); // <root>/dist/index.js -> <root>
  const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as { bin?: { pi?: string } };
  const cli = join(packageRoot, manifest.bin?.pi ?? "dist/bundle/cli.js");
  if (!existsSync(cli)) throw new Error(`Pi CLI not found at ${cli}. Run "npm install".`);
  return cli;
}

export function buildPiLaunch(options: PiLaunchOptions): PiLaunch {
  const args = [resolvePiCli(), "--mode", "rpc", ...safetyArgs()];
  if (options.ephemeral) args.push("--no-session");
  else if (options.resumeSessionFile && existsSync(options.resumeSessionFile)) args.push("--session", options.resumeSessionFile);
  else if (options.continueLast) args.push("--continue");
  return {
    // Run Pi with the same Node binary that runs this server.
    command: process.execPath,
    args,
    // PI_OFFLINE stops Pi's startup calls to pi.dev (version check, model
    // catalog refresh). Model inference is then the only outbound traffic.
    env: { ...process.env, PI_OFFLINE: "1" },
  };
}

/**
 * Start the recorded stand-in instead of Pi (`npm run demo`). No model is
 * called and no tool runs; see `src/demo/recorded-pi.ts`.
 */
export function buildDemoLaunch(): PiLaunch {
  const dir = fileURLToPath(new URL("../demo/", import.meta.url));
  return {
    command: process.execPath,
    args: [join(dir, "recorded-pi.ts"), join(dir, "edit-and-bash.jsonl")],
    env: { ...process.env },
  };
}
