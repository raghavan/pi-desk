/**
 * Running a shell command with the internet switched off.
 *
 * In "auto-approve local" mode a command the user was not asked about runs
 * inside macOS's own sandbox (`sandbox-exec`, the mechanism behind App
 * Sandbox). The profile below lets the command do what it likes on this Mac
 * and refuses the ways out of it:
 *
 *  - every network connection except to this machine (`localhost`), so dev
 *    servers and tests still work;
 *  - asking another app to do something (`open <url>`, Apple events), which
 *    would hand the request to a program that is not in the sandbox;
 *  - starting background jobs (launchd, cron, at), which run later, outside;
 *  - writing to the places macOS and the shell run things from on their own
 *    (shell profiles, LaunchAgents, SSH and git settings), and to Pi Desk's
 *    own settings.
 *
 * What it is not: a wall against a command written to get around it. A
 * program on this Mac that forwards to the internet (a local proxy, Docker)
 * is reachable through `localhost`, and a file written now can be run later
 * by something outside the sandbox (a git hook, a package script). It stops
 * ordinary commands from reaching out unasked; it does not make hostile code
 * safe to run.
 *
 * Only macOS has `sandbox-exec`. Elsewhere the mode is not offered.
 */
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const INNER_SHELL = "/bin/bash";

export function sandboxAvailable(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin" && existsSync(SANDBOX_EXEC) && existsSync(INNER_SHELL);
}

/** Files in the home folder that a shell or a tool reads and acts on by itself. */
const HOME_FILES = [".zshrc", ".zshenv", ".zprofile", ".zlogin", ".bashrc", ".bash_profile", ".bash_login", ".profile", ".gitconfig"];
/** Folders in the home folder with the same property. */
const HOME_FOLDERS = ["Library/LaunchAgents", ".ssh", ".config/git"];

export interface SandboxOptions {
  /** Folders nothing run without asking may write to: Pi Desk's own settings. */
  sealed: readonly string[];
  home?: string;
}

/** The sandbox profile, in Apple's profile language. Later rules win over earlier ones. */
export function sandboxProfile(options: SandboxOptions): string {
  const home = real(options.home ?? homedir());
  const files = HOME_FILES.map((name) => `(literal ${quote(join(home, name))})`);
  const folders = [...HOME_FOLDERS.map((name) => join(home, name)), ...options.sealed.map(real)].map((path) => `(subpath ${quote(path)})`);
  return [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    // Out: only to this machine. The rule must name the far end; one that names
    // the near end ("local ip") also matches a connection to anywhere.
    '(allow network-outbound (remote ip "localhost:*"))',
    // In: a server started by the command may listen, and is reachable from this machine only.
    '(allow network-bind (local ip "*:*"))',
    '(allow network-inbound (local ip "localhost:*"))',
    // A login to this Mac over SSH would be a shell outside the sandbox.
    '(deny network-outbound (remote ip "localhost:22"))',
    "(deny lsopen)",
    "(deny appleevent-send)",
    "(deny job-creation)",
    '(deny process-exec (literal "/bin/launchctl") (literal "/usr/bin/crontab") (literal "/usr/bin/at") (literal "/usr/bin/batch"))',
    `(deny file-write* ${[...files, ...folders].join(" ")})`,
  ].join("\n");
}

/** Words in a variable's name (split at `_`) that mark it as a credential. */
const SECRET_WORDS = new Set(["KEY", "KEYS", "APIKEY", "TOKEN", "TOKENS", "SECRET", "SECRETS", "PASSWORD", "PASSWD", "CREDENTIAL", "CREDENTIALS", "PAT"]);
/** Named like one, but they point at local helpers a command may need offline (commit signing, the keychain). */
const NOT_SECRETS = new Set(["SSH_AUTH_SOCK", "GPG_AGENT_INFO", "GPG_TTY"]);

/** Is this environment variable, by its name, a credential? */
export function looksLikeSecret(name: string): boolean {
  if (NOT_SECRETS.has(name)) return false;
  return name.toUpperCase().split(/_+/).some((word) => SECRET_WORDS.has(word));
}

/**
 * The environment for a command run without asking: the same, less the
 * credentials (API keys, tokens, passwords) the app was started with.
 *
 * Pi's guidance is to keep credentials out of reach of generated commands
 * where possible. Such a command has the internet switched off, so a token is
 * of no use to it, and it was never shown to you: it gets none. A command you
 * were asked about runs with everything, as before, so `gh`, `npm publish`
 * and the like still find their tokens.
 */
export function withoutSecrets(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !looksLikeSecret(name)));
}

/** The command line that runs `command` under `profile`, with the same exit code and output. */
export function wrapForSandbox(command: string, profile: string): string {
  return `${SANDBOX_EXEC} -p ${shellQuote(profile)} ${INNER_SHELL} -c ${shellQuote(command)}`;
}

/** What the model is told when a sandboxed command seems to have needed the internet. */
export const NO_INTERNET_HINT =
  "[Pi Desk] This command ran with internet access switched off, and its output suggests it tried to reach the internet. If it needs the internet, run it again with PI_DESK_INTERNET=1 in front of it: the user is then asked whether to allow it.";

const NO_INTERNET =
  /could not resolve host|couldn't resolve host|could not resolve hostname|name or service not known|temporary failure in name resolution|nodename nor servname|getaddrinfo|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|network is unreachable|failed to connect to|couldn't connect to server|unable to access 'https?:|could not connect to|connection refused|operation not permitted.*connect|\b(connect|socket)\b[\s\S]{0,300}operation not permitted|connect EPERM|no servers could be reached|LSOpenURLsWithCompletionHandler|dns error|failed to lookup address|request to https?:\S+ failed/i;

/** Does this output read like a command that could not reach the internet? */
export function looksLikeNoInternet(output: string): boolean {
  return NO_INTERNET.test(output);
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** A string in the profile language. */
function quote(text: string): string {
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}
