/**
 * Where Pi lives and how we start it. All launch policy is in this one file.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { KB_ROOT_ENV } from "../pi-extension/kb-tools.ts";
import { ALLOWED_TOOLS, DESK_TOOLS, KB_TOOLS, WEB_TOOLS } from "../pi-extension/policy.ts";
import { WEB_SEARCH_KEYS_ENV } from "../pi-extension/web-search.ts";
import { isModelRef } from "../shared/protocol.ts";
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
  return defaultModelSetting(settingsDir).model ?? undefined;
}

const DEFAULT_MODEL_ENV = "PI_DESK_DEFAULT_MODEL";

/** What the settings page shows: the default model, and whether `PI_DESK_DEFAULT_MODEL` sets it (then the page cannot). */
export function defaultModelSetting(settingsDir: string): { model: string | null; fromEnv: boolean } {
  const fromEnv = process.env[DEFAULT_MODEL_ENV];
  if (fromEnv) return { model: fromEnv, fromEnv: true };
  const model = readSettings(settingsDir)["defaultModel"];
  return { model: typeof model === "string" && model !== "" ? model : null, fromEnv: false };
}

/**
 * Set the model new conversations start on (`null`: Pi's own default), keeping
 * every other entry of `settings.json`. Threads already running keep theirs.
 */
export function writeDefaultModel(settingsDir: string, model: string | null): void {
  if (model !== null && !isModelRef(model)) throw new Error("A model is named as provider/id.");
  const file = join(settingsDir, "settings.json");
  let settings: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
      settings = parsed as Record<string, unknown>;
    } catch {
      // Never overwrite a file we cannot read: what else it holds would be lost.
      throw new Error(`${file} is not valid JSON. Fix it by hand first.`);
    }
  }
  if (model === null) delete settings["defaultModel"];
  else settings["defaultModel"] = model;
  mkdirSync(settingsDir, { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, file);
}

function readSettings(settingsDir: string): Record<string, unknown> {
  try {
    const settings: unknown = JSON.parse(readFileSync(join(settingsDir, "settings.json"), "utf8"));
    if (typeof settings === "object" && settings !== null && !Array.isArray(settings)) return settings as Record<string, unknown>;
  } catch {
    // no settings file, or not JSON: nothing was configured there
  }
  return {};
}

const PERMISSION_GATE = fileURLToPath(new URL("../pi-extension/permission-gate.ts", import.meta.url));

/**
 * What Pi loads and offers:
 *  1. Pi's own extensions and MCP servers load as they do in the terminal
 *     (`~/.pi/agent/extensions`, `~/.pi/agent/mcp.json`): Pi Desk depends on
 *     them, e.g. the `router/auto` model of an extension. Their tools are put
 *     to the permission gate like any other call (policy rule 1a).
 *  2. `--tools` adds the tools the policy knows to Pi's defaults (the `+name`
 *     form, so tools of extensions stay on).
 *  3. `--no-approve`: files a project folder brings for Pi (`.pi/settings.json`,
 *     `.pi/SYSTEM.md`, project skills and prompts) are not loaded. In RPC mode
 *     Pi cannot ask about project trust, so the decision is made here, every
 *     time, instead of depending on what was once saved in `~/.pi/agent/trust.json`
 *     (Pi's guidance for runs that cannot show its trust prompt). `--no-themes`:
 *     themes colour Pi's terminal, which Pi Desk does not use.
 *  4. The permission gate (`--extension`) checks every tool call before it
 *     runs: project folder only, and, by the thread's mode, your permission
 *     before a command or a tool of an extension or MCP server.
 *
 * What these are not: an operating-system boundary. Pi, its extensions, MCP
 * servers, the gate and the reading tools run with your user's rights, and a
 * command you allow runs as you. Extension code runs inside Pi without passing
 * the gate; only the tool calls it offers the model are checked. With
 * "read-only internet" on, a command is put in macOS's sandbox, and that only
 * takes your logins and a few files away (see `sandbox.ts`); a tool of an
 * extension or MCP server cannot be put there, so it is asked about every time.
 */
function safetyArgs(kb: boolean, threads: boolean, web: boolean): string[] {
  const tools = [...ALLOWED_TOOLS, ...DESK_TOOLS, ...(kb ? KB_TOOLS : []), ...(threads ? THREAD_TOOLS : []), ...(web ? WEB_TOOLS : [])];
  return ["--tools", tools.map((tool) => `+${tool}`).join(","), "--no-approve", "--no-themes", "--extension", PERMISSION_GATE];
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
