/**
 * Where Pi lives and how we start it. All launch policy is in this one file.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { KB_ROOT_ENV } from "../pi-extension/kb-tools.ts";
import { ALLOWED_TOOLS, DESK_TOOLS, KB_TOOLS, WEB_TOOLS } from "../pi-extension/policy.ts";
import { WEB_SEARCH_KEYS_ENV } from "../pi-extension/web-search.ts";
import { THREAD_TOOLS, THREAD_TOOLS_ENV } from "../shared/thread-tool-wire.ts";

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
  /** The knowledge base. With it, Pi gets the two tools that look things up there (`kb_search`, `kb_read`). */
  kbRoot?: string;
  /** Only hosts owned by ThreadHub can service project/thread tools. */
  threadTools?: boolean;
  /** Model for a new session (`provider/id`, Pi's `--model`). Never applied to a resumed one, which keeps its own. */
  defaultModel?: string;
  /** The secrets file that holds the Brave Search key. With it, Pi gets `web_search`. */
  webSearchKeys?: string;
}

/**
 * The secrets file `web_search` reads its Brave key from: `PI_DESK_SECRETS_FILE`, else `"secretsFile"` in
 * `settings.json` in Pi Desk's settings folder (sealed against Pi). It must be an absolute path to a file that
 * exists; only its path is passed to Pi, never what it holds. Neither set: no web search.
 */
export function findSecretsFile(settingsDir: string): string | undefined {
  let file = process.env["PI_DESK_SECRETS_FILE"];
  if (!file) {
    try {
      const settings: unknown = JSON.parse(readFileSync(join(settingsDir, "settings.json"), "utf8"));
      const value = typeof settings === "object" && settings !== null ? (settings as Record<string, unknown>)["secretsFile"] : undefined;
      if (typeof value === "string") file = value;
    } catch {
      // no settings file, or not JSON: nothing was configured there
    }
  }
  if (!file) return undefined;
  if (file.startsWith("~/")) file = join(homedir(), file.slice(2));
  return isAbsolute(file) && existsSync(file) ? file : undefined;
}

/**
 * The model new conversations start on: `PI_DESK_DEFAULT_MODEL`, else
 * `"defaultModel"` in `settings.json` in Pi Desk's settings folder (the one
 * sealed against Pi, so a thread cannot change it). Neither set: Pi's own default.
 */
export function findDefaultModel(settingsDir: string): string | undefined {
  const fromEnv = process.env["PI_DESK_DEFAULT_MODEL"];
  if (fromEnv) return fromEnv;
  try {
    const settings: unknown = JSON.parse(readFileSync(join(settingsDir, "settings.json"), "utf8"));
    const model = typeof settings === "object" && settings !== null ? (settings as Record<string, unknown>)["defaultModel"] : undefined;
    if (typeof model === "string" && model !== "") return model;
  } catch {
    // no settings file, or not JSON: nothing was configured there
  }
  return undefined;
}

const PERMISSION_GATE = fileURLToPath(new URL("../pi-extension/permission-gate.ts", import.meta.url));

/**
 * What Pi is allowed to load and offer. Four layers that narrow what the model
 * can reach:
 *  1. `--tools` offers the model only the tools the policy knows; `--no-mcp`
 *     keeps MCP servers and their tools out entirely.
 *  2. `--no-extensions` loads no extension but ours. An extension runs with
 *     full rights inside Pi and could switch tools back on or answer for you,
 *     so none is loaded that this app did not put there.
 *  3. `--no-approve`: files a project folder brings for Pi (`.pi/settings.json`,
 *     `.pi/SYSTEM.md`, project skills and prompts) are not loaded. In RPC mode
 *     Pi cannot ask about project trust, so the decision is made here, every
 *     time, instead of depending on what was once saved in `~/.pi/agent/trust.json`
 *     (Pi's guidance for runs that cannot show its trust prompt). With Pi's
 *     default settings this is what happened anyway. `--no-themes`: themes
 *     colour Pi's terminal, which Pi Desk does not use.
 *  4. The permission gate (passed explicitly, which `--no-extensions` still
 *     honours) checks every tool call before it runs: project folder only,
 *     and your permission before a file change or a command.
 *
 * What these are not: an operating-system boundary. Pi, the gate and the
 * reading tools run with your user's rights, and a command you allow runs as
 * you. Only a command run without asking ("auto-approve local") is put in
 * macOS's sandbox, and that only takes the internet and a few files away (see
 * `sandbox.ts`). Pi's own guidance is that real isolation comes from running
 * Pi in a container, VM or separate account; this layering reduces what the
 * model is offered, it does not make hostile code safe to run.
 */
function safetyArgs(kb: boolean, threads: boolean, web: boolean): string[] {
  return ["--tools", [...ALLOWED_TOOLS, ...DESK_TOOLS, ...(kb ? KB_TOOLS : []), ...(threads ? THREAD_TOOLS : []), ...(web ? WEB_TOOLS : [])].join(","), "--no-mcp", "--no-extensions", "--no-approve", "--no-themes", "--extension", PERMISSION_GATE];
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
  const kb = options.kbRoot !== undefined && options.kbRoot !== "";
  const web = options.webSearchKeys !== undefined && options.webSearchKeys !== "";
  const args = [resolvePiCli(), "--mode", "rpc", ...safetyArgs(kb, options.threadTools === true, web)];
  if (options.ephemeral) args.push("--no-session");
  else if (options.resumeSessionFile && existsSync(options.resumeSessionFile)) args.push("--session", options.resumeSessionFile);
  else if (options.continueLast) args.push("--continue");
  const fresh = options.ephemeral || !(options.resumeSessionFile && existsSync(options.resumeSessionFile)) && !options.continueLast;
  if (fresh && options.defaultModel) args.push("--model", options.defaultModel);
  return {
    // Run Pi with the same Node binary that runs this server.
    command: process.execPath,
    args,
    // PI_OFFLINE stops Pi's startup calls to pi.dev (version check, model
    // catalog refresh). Model inference is then the only outbound traffic.
    // Passed on with the rest of this process's environment: the port of the server's own web server
    // (`SERVER_PORT_ENV`, set by `web-server.ts` once it listens), which the sandbox closes to unasked commands.
    env: { ...process.env, PI_OFFLINE: "1", [THREAD_TOOLS_ENV]: options.threadTools ? "1" : "0", ...(kb ? { [KB_ROOT_ENV]: options.kbRoot } : {}), ...(web ? { [WEB_SEARCH_KEYS_ENV]: options.webSearchKeys } : {}) },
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
