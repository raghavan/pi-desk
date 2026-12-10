/**
 * Running a shell command without the user's logins.
 *
 * With "read-only internet" on, a command runs inside macOS's own sandbox
 * (`sandbox-exec`, the mechanism behind App Sandbox). The idea: almost every
 * write on the internet needs a login (`git push`, `npm publish`, `gh`, a
 * cloud CLI), so a command that cannot reach a login can fetch and cannot
 * publish. Nothing reads the command's text or its traffic; the kernel keeps
 * the logins out of reach. The profile below lets the command do what it
 * likes, the internet included, and refuses:
 *
 *  - reading the places that hold keys and logins (`secrets.ts`): `~/.ssh`,
 *    the keychains, `~/.netrc`, `~/.npmrc`, the `gh` and cloud CLI settings,
 *    browser profiles;
 *  - the services that hand logins out: the keychain's (`securityd`, `secd`)
 *    and the SSH and GPG agents' sockets;
 *  - asking another app to do something (`open <url>`, Apple events), which
 *    would hand the request to a program that is signed in;
 *  - starting background jobs (launchd, cron, at), which run later, outside;
 *  - writing to the places macOS and the shell run things from on their own
 *    (shell profiles, LaunchAgents, SSH and git settings), and to Pi Desk's
 *    own settings and its own program: the permission gate is read from its
 *    source file each time Pi starts, so a command that could rewrite that
 *    file would decide what the next one may do;
 *  - connecting to Pi Desk's own server on this machine, which does what the
 *    page asks of it, and writing in the knowledge base's `traces` folders.
 *
 * The credentials in the environment (API keys, tokens) are left out as well
 * (`withoutSecrets`).
 *
 * What it is not: a wall against sending things out. A command can still
 * upload a file to a server that asks for no login, and a login kept in a
 * place this list does not know (a token in a project's own `.env`, in a
 * file called `notes.txt`) is read like any other file. It keeps a command
 * from acting as you on the internet; it does not make hostile code safe.
 *
 * Only macOS has `sandbox-exec`. Elsewhere the switch is not offered.
 */
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loginPlaces } from "./secrets.ts";

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const INNER_SHELL = "/bin/bash";

/** Set by the server once it listens (`web-server.ts`); Pi and this extension inherit it (`pi-launch.ts`). */
export const SERVER_PORT_ENV = "PI_DESK_SERVER_PORT";

/**
 * Where Pi Desk itself is installed: the folder that holds `src/` and
 * `node_modules/`, two above this file. Inside the Mac app that is a folder in
 * the app, so the app's own code is covered as well.
 */
export const INSTALL_ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");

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
  /** Where Pi Desk's own code is. Defaults to where this file was loaded from. */
  installRoot?: string;
  /**
   * The folders Pi's file tools may change without asking (the project and the folders added for writing).
   * When Pi Desk's own code is inside one, Pi Desk itself is what is being worked on: `write` and `edit` can
   * change that code already, and its build and tests must be able to write there, so it is not closed.
   */
  writable?: readonly string[];
  /** The knowledge base, when there is one: its `traces` folders are not written to. */
  kbRoot?: string;
  /** The port of Pi Desk's own server, when known: no connection is made to it. */
  serverPort?: number;
  /** Files that hold keys outside the usual places, such as the secrets file `web_search` reads its key from: not read. */
  keyFiles?: readonly string[];
}

/** The sandbox profile, in Apple's profile language. Later rules win over earlier ones. */
export function sandboxProfile(options: SandboxOptions): string {
  const home = real(options.home ?? homedir());
  const files = HOME_FILES.map((name) => `(literal ${quote(join(home, name))})`);
  const installRoot = real(options.installRoot ?? INSTALL_ROOT);
  const ownCode = (options.writable ?? []).map(real).some((folder) => installRoot === folder || installRoot.startsWith(`${folder}/`)) ? [] : [installRoot];
  const folders = [...HOME_FOLDERS.map((name) => join(home, name)), ...options.sealed.map(real), ...ownCode].map((path) => `(subpath ${quote(path)})`);
  // `<knowledge base>/projects/<project>/traces`, in any mix of capitals (one folder on a Mac's usual disk).
  const kb = options.kbRoot === undefined || options.kbRoot === "" ? null : real(options.kbRoot);
  const traces = kb === null ? [] : [`(regex ${quote(`^${escapeRegex(kb)}/projects/[^/]+/[Tt][Rr][Aa][Cc][Ee][Ss](/|$)`)})`];
  const port = options.serverPort;
  const server = port !== undefined && Number.isInteger(port) && port > 0 && port < 65536 ? [`(remote tcp "localhost:${port}")`] : [];
  const logins = loginPlaces(home);
  const keyFiles = (options.keyFiles ?? []).filter((path) => path !== "").flatMap((path) => [...new Set([path, real(path)])]);
  const closed = [...logins.folders.map((path) => `(subpath ${quote(path)})`), ...[...logins.files, ...keyFiles].map((path) => `(literal ${quote(path)})`)];
  // The sockets of the agents that sign for you: the SSH agent macOS starts, GPG's, 1Password's.
  const agents = ["/com\\.apple\\.launchd\\.[^/]+/Listeners$", `^${escapeRegex(home)}/\\.gnupg/`, "/Library/Group Containers/[^/]*1password[^/]*/"].map((pattern) => `(remote unix-socket (path-regex #"${pattern}"))`);
  return [
    "(version 1)",
    "(allow default)",
    // The places that hold keys and logins are not read ...
    `(deny file-read* ${closed.join(" ")})`,
    // ... and the services that hand logins out are not asked: the keychain's, and the agents that sign for you.
    '(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd") (global-name "com.apple.secd"))',
    // A login to this Mac over SSH would be a shell outside the sandbox. And Pi Desk's
    // own server, when its port is known: a command nobody was asked about has nothing to say to it.
    // Written as "tcp", not "ip": macOS honours a rule that closes one port only when it is.
    `(deny network-outbound ${['(remote tcp "localhost:22")', ...server, ...agents].join(" ")})`,
    "(deny lsopen)",
    "(deny appleevent-send)",
    "(deny job-creation)",
    '(deny process-exec (literal "/bin/launchctl") (literal "/usr/bin/crontab") (literal "/usr/bin/at") (literal "/usr/bin/batch"))',
    `(deny file-write* ${[...files, ...folders, ...traces].join(" ")})`,
  ].join("\n");
}

/** Words in a variable's name (split at `_`) that mark it as a credential. */
const SECRET_WORDS = new Set(["KEY", "KEYS", "APIKEY", "TOKEN", "TOKENS", "SECRET", "SECRETS", "PASSWORD", "PASSWD", "CREDENTIAL", "CREDENTIALS", "PAT"]);
/** Named like one, but only say where a terminal is. */
const NOT_SECRETS = new Set(["GPG_TTY"]);
/** Not named like one, but they lead to an agent that signs for the user. */
const AGENTS = new Set(["SSH_AUTH_SOCK", "GPG_AGENT_INFO"]);

/** Is this environment variable, by its name, a credential? */
export function looksLikeSecret(name: string): boolean {
  if (NOT_SECRETS.has(name)) return false;
  if (AGENTS.has(name)) return true;
  return name.toUpperCase().split(/_+/).some((word) => SECRET_WORDS.has(word));
}

/**
 * The environment for a command run without the user's logins: the same,
 * less the credentials (API keys, tokens, passwords) the app was started with
 * and the way to the agents that sign for the user.
 *
 * Pi's guidance is to keep credentials out of reach of generated commands
 * where possible. A command the user allowed "with my logins" runs with
 * everything, so `gh`, `npm publish` and the like still find their tokens.
 */
export function withoutSecrets(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !looksLikeSecret(name)));
}

/** The command line that runs `command` under `profile`, with the same exit code and output. */
export function wrapForSandbox(command: string, profile: string): string {
  return `${SANDBOX_EXEC} -p ${shellQuote(profile)} ${INNER_SHELL} -c ${shellQuote(command)}`;
}

/** Put in front of a command, this asks for the user's logins: the user is then asked. */
export const LOGINS_MARKER = "PI_DESK_LOGINS=1";

/** Does the command ask to be run with the user's logins? Only as its very first word. */
export function asksForLogins(command: string): boolean {
  return new RegExp(`^\\s*${LOGINS_MARKER}(\\s|$)`).test(command);
}

/** What the model is told when a command run without logins seems to have needed one. */
export const NEEDS_LOGIN_HINT = `[Pi Desk] This command ran without the user's logins (keys, tokens, the keychain), and its output suggests it needed one. If it does, run it again with ${LOGINS_MARKER} in front of it: the user is then asked whether to allow it.`;

const NEEDS_LOGIN =
  /permission denied \(publickey|could not read (username|password)|authentication failed|authentication required|terminal prompts disabled|not logged in|gh auth login|npm login|npm adduser|ENEEDAUTH|E401\b|\b401 unauthorized|\b403 forbidden|requires authentication|unable to locate credentials|no credentials|credentials? (were )?not found|could not find default credentials|login required|please (log|sign) in|access token|operation not permitted|not authorized|unauthorized|invalid username or password|host key verification failed|no such identity|sign_and_send_pubkey/i;

/** Does this output read like a command that needed a login it could not reach? */
export function looksLikeNeedsLogin(output: string): boolean {
  return NEEDS_LOGIN.test(output);
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A string in the profile language. */
function quote(text: string): string {
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}
