/**
 * The permission policy: given a tool call, decide whether it runs, is
 * refused, or needs the user's answer. No Pi types, no UI — a function from
 * (tool, arguments, project folder, standing grants) to a verdict, so the
 * whole policy can be tested without Pi or a model.
 *
 * The rules
 *  1. Only the tools in `TOOL_RULES` may run at all, and the two that read
 *     the knowledge base (`KB_TOOLS`), which confine themselves.
 *  2. A tool that takes a path may only touch paths inside the project folder,
 *     after following symlinks. This is a fixed rule: the user is not asked.
 *  3. Reading and changing files inside the project needs no permission. A
 *     folder added for reading only is the exception: a change there is
 *     refused, and the user is not asked.
 *  3a. With "read anywhere" on (`env.readAnywhere`), rule 2 holds for changes
 *      only. The reading tools may then go anywhere on this Mac except the
 *      places that hold secrets (`secrets.ts`) and Pi Desk's own sealed
 *      folders. The folders of the thread stay what they were for everything
 *      else: where Pi works, and the only places it may change.
 *  4. Running a command (`bash`) needs the user's permission, unless a
 *     standing grant from this session covers it.
 *
 * What rule 2 cannot do: confine `bash`. A shell command can name any file in
 * ways no parser of ours would catch, so `bash` is never auto-approved by
 * shape — the user sees the whole command and answers.
 *
 * "Ask before the internet only" mode (`env.auto`) replaces rule 4 with a
 * different line: what stays on this Mac runs without asking, what reaches the
 * internet is asked about.
 *  4b. A command that does not look like it needs the internet runs without
 *      asking, with the internet switched off (`sandbox.ts`). The sandbox, not
 *      the reading of the command, is what keeps it local. So does an internet
 *      command that can do its work here: `npx` of a program installed in the
 *      project, `curl localhost`, anything told `--offline`.
 *  4c. A command that does look like it needs the internet (`internet.ts`), or
 *      that asks for it, is put to the user, unless an answer they saved
 *      covers it. It then runs as it would have before, with the internet.
 */
import { existsSync, lstatSync, realpathSync as realpathAsWritten, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyCommand, coveredBySaved } from "./internet.ts";
import { containsSecrets, secretReason } from "./secrets.ts";
import { THREAD_TOOLS } from "../shared/thread-tool-wire.ts";

/**
 * The real location of a path, in the spelling the disk has. On a Mac's usual
 * disk "VENDOR" and "vendor" are one folder; the plain `realpathSync` returns
 * whichever was asked for, and a comparison of the two spellings would then
 * miss a folder that is sealed or read-only. The native call returns the one
 * true spelling.
 */
const realpathSync = (path: string): string => realpathAsWritten.native(path);

type ToolClass = "read" | "change" | "command";

interface ToolRule {
  class: ToolClass;
  /** Does the tool take a `path` argument, and must it be given? */
  path?: "required" | "optional";
  /** Glob arguments, matched below `path`. They must not be able to point elsewhere. */
  globs?: readonly string[];
}

const TOOL_RULES: Readonly<Record<string, ToolRule>> = {
  read: { class: "read", path: "required" },
  ls: { class: "read", path: "optional" },
  grep: { class: "read", path: "optional", globs: ["glob"] },
  find: { class: "read", path: "optional", globs: ["pattern"] },
  write: { class: "change", path: "required" },
  edit: { class: "change", path: "required" },
  bash: { class: "command" },
};

/** The tools Pi is started with. Anything else is refused by rule 1. */
export const ALLOWED_TOOLS: readonly string[] = Object.keys(TOOL_RULES);

/**
 * The tools that look things up in the knowledge base (`kb-tools.ts`), offered when the server has one.
 * They take no path that could point elsewhere and change nothing, so they run without a question.
 */
export const KB_TOOLS: readonly string[] = ["kb_search", "kb_read"];

/** A standing permission for the rest of the session. */
export type Grant =
  /** One exact shell command, character for character. */
  `command:${string}`;

export type Verdict =
  | {
      action: "allow";
      /** The checked absolute path; the tool must be run on exactly this. */
      path?: string;
      /** True when a standing grant, not the nature of the call, is why it may run. */
      standing: boolean;
      /** A read outside the thread's folders, allowed because "read anywhere" is on. */
      outside?: true;
      /**
       * Set in "ask before the internet only" mode, where the mode is why the call may run:
       * `local` a command to run with the internet off, `saved` an internet command the user said to always allow.
       */
      auto?: "local" | "saved";
    }
  | { action: "ask"; kind: "command"; grant: Grant; command: string }
  /** `publish`, `names`, `rules`: see `Reach` in `internet.ts`. No answer to this becomes a session grant. */
  | { action: "ask"; kind: "internet"; command: string; publish: boolean; names: string[]; rules: string[] }
  /**
   * `folder`: the call was refused only because its path is outside the thread's folders, and this folder (a real
   * path) could be added to the thread to let it run. The gate may put that to the user; see `suggestFolder`.
   */
  | { action: "block"; reason: string; folder?: { path: string; file: string; access: "read" | "write" } };

export interface PolicyEnv {
  /** The project folder. */
  cwd: string;
  /** For `~`. Defaults to the real home directory. */
  home?: string;
  /** Folders the user added to the conversation. File tools may work in them as in the project folder. */
  folders?: readonly string[];
  /** Added folders Pi may read but not change with `write` or `edit`. Each is also in `folders`. The deepest folder a path is in decides. */
  readOnly?: readonly string[];
  /** Places no file tool may touch, even inside an added folder: where Pi Desk keeps the list of added folders and its settings. */
  sealed?: readonly string[];
  /** "Read anywhere" is on: the reading tools may leave the thread's folders, except for places that hold secrets. */
  readAnywhere?: boolean;
  /** Present when "ask before the internet only" is on. `saved`: the internet commands the user said to always allow. */
  auto?: { saved: ReadonlySet<string> };
}

export function evaluate(toolName: string, input: unknown, env: PolicyEnv, grants: ReadonlySet<string>): Verdict {
  // Thread tools use the owning host's bounded RPC bridge; start_thread asks once in execute().
  if (KB_TOOLS.includes(toolName) || (THREAD_TOOLS as readonly string[]).includes(toolName)) return { action: "allow", standing: false };
  const rule = Object.hasOwn(TOOL_RULES, toolName) ? TOOL_RULES[toolName] : undefined;
  if (!rule) return block(`The "${toolName}" tool is not enabled. Tools that may run: ${ALLOWED_TOOLS.join(", ")}.`);
  const args = isRecord(input) ? input : {};

  let path: string | undefined;
  let outside = false;
  if (rule.path) {
    const raw = args["path"];
    if (raw === undefined || raw === null) {
      if (rule.path === "required") return block(`The "${toolName}" tool needs a path.`);
    } else if (typeof raw !== "string") {
      return block(`The path given to "${toolName}" is not text.`);
    } else {
      const checked = resolveInProject(raw, env);
      if (checked.inside) path = checked.path;
      else if (rule.class === "read" && env.readAnywhere) {
        const far = resolveOutside(raw, env, toolName === "grep" || toolName === "find");
        if (!far.ok) return block(far.reason);
        path = far.path;
        outside = true;
      } else {
        const folder = suggestFolder(checked.shown, env);
        const reason = outsideReason(checked.shown, env);
        return folder === null ? block(reason) : { action: "block", reason, folder: { path: folder, file: checked.shown, access: rule.class === "read" ? "read" : "write" } };
      }
    }
  }
  for (const name of rule.globs ?? []) {
    const glob = args[name];
    if (typeof glob === "string" && globCanLeave(glob)) {
      return block(`The ${name} "${glob}" could match files outside the project folder. Use a pattern relative to the search path, without "..".`);
    }
  }

  switch (rule.class) {
    case "read":
      return { action: "allow", standing: false, ...(path === undefined ? {} : { path }), ...(outside ? { outside: true as const } : {}) };
    case "change": {
      if (path === undefined) return block(`The "${toolName}" tool needs a path.`);
      const closed = readOnlyRoot(path, env);
      if (closed !== null) {
        return block(`"${path}" is in ${closed}, which the user added to this conversation for reading only. The user was not asked; do not retry with another spelling of the path, and do not make the change with a shell command instead. If the work needs a change there, tell the user: they can allow changes to that folder in Pi Desk.`);
      }
      return { action: "allow", standing: false, path };
    }
    case "command": {
      const command = args["command"];
      if (typeof command !== "string" || command.trim() === "") return block("The command is empty.");
      if (env.auto) {
        const reach = classifyCommand(command, { hasBin: (name) => hasLocalBin(name, env.cwd) });
        if (!reach.internet) return { action: "allow", standing: false, auto: "local" };
        if (coveredBySaved(command, env.auto.saved)) return { action: "allow", standing: false, auto: "saved" };
        return { action: "ask", kind: "internet", command, publish: reach.publish, names: reach.names, rules: reach.rules };
      }
      const grant: Grant = `command:${command}`;
      return grants.has(grant) ? { action: "allow", standing: true } : { action: "ask", kind: "command", grant, command };
    }
  }
}

/** Is `name` a program installed in the project: in `node_modules/.bin` of the working folder or of a folder above it? */
function hasLocalBin(name: string, cwd: string): boolean {
  for (let dir = cwd; ; ) {
    if (existsSync(join(dir, "node_modules", ".bin", name))) return true;
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

// ---- paths ------------------------------------------------------------------

export type PathCheck =
  /** `path` is absolute and normalized; hand exactly this string to the tool. */
  | { inside: true; path: string }
  /** `shown` is the best description of where the path leads, for the refusal message. */
  | { inside: false; shown: string };

/**
 * Is `raw` inside the project, once every symlink on the way is followed?
 *
 * Two things make this more than `startsWith`:
 *
 *  - Pi does not use the path as written. It replaces unusual space
 *    characters, drops a leading "@", expands "~", and accepts "file://"
 *    URLs. A check that read the text differently from the tool would be
 *    checking a different file. So this normalizes the same way, and the
 *    caller then gives the *result* to the tool. An absolute, normalized
 *    path passes through Pi's own resolver unchanged, so what was checked is
 *    what runs.
 *
 *  - "/project/link/secret" is not in the project if `link` points to "/etc".
 *    The location is judged by `realpath`, not by spelling. For a file that
 *    does not exist yet, the deepest folder that does exist is what counts.
 */
export function resolveInProject(raw: string, env: PolicyEnv): PathCheck {
  let absolute: string;
  try {
    absolute = normalizeLikePi(raw, env.cwd, env.home ?? homedir());
  } catch {
    return { inside: false, shown: raw }; // e.g. a malformed file:// URL
  }
  if (absolute.includes("\0")) return { inside: false, shown: raw };
  try {
    const real = realLocation(absolute);
    if (real === null) return { inside: false, shown: absolute };
    if ((env.sealed ?? []).some((place) => within(real, realOrSelf(place)))) return { inside: false, shown: real };
    // The project folder, then each folder the user added. Each is judged by where it really is.
    const roots = [realpathSync(env.cwd), ...(env.folders ?? []).map(realOrSelf)];
    return roots.some((root) => within(real, root)) ? { inside: true, path: absolute } : { inside: false, shown: real };
  } catch {
    // Could not examine the filesystem (permissions, a loop of links): not provably inside.
    return { inside: false, shown: absolute };
  }
}

/**
 * The read-only folder that `absolute` (a path already found to be inside) belongs to, or null when it may be changed.
 * Of all the folders the path is in, the deepest decides: a folder for writing inside one for reading stays writable.
 */
function readOnlyRoot(absolute: string, env: PolicyEnv): string | null {
  const closed = (env.readOnly ?? []).map(realOrSelf);
  if (closed.length === 0) return null;
  let real: string | null;
  try {
    real = realLocation(absolute);
  } catch {
    real = null;
  }
  // Cannot say where it is: not provably writable. Name the first read-only folder as the reason.
  if (real === null) return closed[0] ?? null;
  let deepest: string | null = null;
  for (const root of [realOrSelf(env.cwd), ...(env.folders ?? []).map(realOrSelf)]) {
    if (within(real, root) && (deepest === null || root.length > deepest.length)) deepest = root;
  }
  return deepest !== null && closed.includes(deepest) ? deepest : null;
}

/**
 * A path outside the thread's folders, for a reading tool, with "read
 * anywhere" on. Allowed unless it is sealed, holds secrets, or (for a search)
 * is a folder with such a place inside it. Judged by where the path really
 * is, like everything else here.
 */
function resolveOutside(raw: string, env: PolicyEnv, search: boolean): { ok: true; path: string } | { ok: false; reason: string } {
  const home = realOrSelf(env.home ?? homedir());
  const closed = (why: string): { ok: false; reason: string } => ({
    ok: false,
    reason: `Pi Desk lets the reading tools go anywhere on this Mac except places that hold secrets. "${raw}" is not read: ${why}. The user was not asked; do not retry with another spelling of the path or with a shell command. If the work needs it, tell the user.`,
  });
  let absolute: string;
  let real: string | null;
  try {
    absolute = normalizeLikePi(raw, env.cwd, env.home ?? homedir());
    real = absolute.includes("\0") ? null : realLocation(absolute);
  } catch {
    return closed("where it leads cannot be made out");
  }
  if (real === null) return closed("where it leads cannot be made out");
  if ((env.sealed ?? []).some((place) => within(real, realOrSelf(place)))) return closed("it is where Pi Desk keeps its own settings");
  const secret = secretReason(real, home);
  if (secret !== null) return closed(secret);
  if (search && containsSecrets(real, home)) return closed("a search of that folder would read into places that hold keys and logins; search a folder inside it instead");
  return { ok: true, path: absolute };
}

/**
 * The folder to offer when a file tool is refused only because `target` (where it leads) is outside the thread's
 * folders: the repository the target is in, else the deepest folder of it that exists. Null when there is nothing
 * safe to offer: the home folder or a folder holding it, a place that holds secrets or has one inside it, Pi Desk's
 * sealed folders or one holding them, or a target whose location cannot be made out.
 */
export function suggestFolder(target: string, env: PolicyEnv): string | null {
  const home = realOrSelf(env.home ?? homedir());
  let dir: string;
  try {
    const real = target.includes("\0") || !isAbsolute(target) ? null : realLocation(resolve(target));
    if (real === null) return null;
    dir = real;
    while (!isDirectory(dir)) {
      const parent = dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  } catch {
    return null;
  }
  // The repository the target is in: that is the unit a thread works in. Never the home folder or above it.
  for (let up = dir; up !== dirname(up) && !within(home, up); up = dirname(up)) {
    if (existsSync(join(up, ".git"))) {
      dir = up;
      break;
    }
  }
  if (within(home, dir)) return null;
  const sealed = (env.sealed ?? []).map(realOrSelf);
  if (sealed.some((place) => within(dir, place) || within(place, dir))) return null;
  if (secretReason(dir, home) !== null || containsSecrets(dir, home)) return null;
  return dir;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

const UNICODE_SPACES = /[  -   　]/g;

/** The same steps, in the same order, as Pi's own path resolution (`utils/paths.js`, Pi 1.7.0). */
function normalizeLikePi(raw: string, cwd: string, home: string): string {
  let path = raw.replace(UNICODE_SPACES, " ");
  if (path.startsWith("@")) path = path.slice(1);
  if (path === "~") path = home;
  else if (path.startsWith("~/")) path = join(home, path.slice(2));
  if (/^file:\/\//.test(path)) path = fileURLToPath(path);
  return isAbsolute(path) ? resolve(path) : resolve(cwd, path);
}

/**
 * Where `absolute` really is: `realpath` of the deepest part that exists, plus
 * the part that does not exist yet. `null` when that cannot be said safely —
 * a symlink whose target is missing, which a write would follow out to
 * wherever it points.
 */
function realLocation(absolute: string): string | null {
  const missing: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      return join(realpathSync(current), ...missing.reverse());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
      if (isSymlink(current)) return null;
      const parent = dirname(current);
      if (parent === current) return null;
      missing.push(basename(current));
      current = parent;
    }
  }
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** A glob is matched below the search path; it must not be absolute or climb out with "..". */
function globCanLeave(glob: string): boolean {
  const pattern = glob.startsWith("!") ? glob.slice(1) : glob;
  return pattern.startsWith("/") || pattern.startsWith("~") || pattern.split(/[\\/]/).includes("..");
}

function outsideReason(shown: string, env: PolicyEnv): string {
  const added = env.folders ?? [];
  const where = added.length === 0 ? `inside the project folder (${env.cwd})` : `inside the project folder (${env.cwd}) and the folders the user added (${added.join(", ")})`;
  return `Pi Desk only lets file tools work ${where}. "${shown}" is outside ${added.length === 0 ? "it" : "them"}. The user was not asked; do not retry with another spelling of the path. If the work needs that place, tell the user: they can add a folder to this conversation in Pi Desk at any time.`;
}

const within = (path: string, root: string): boolean => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/** `realpath`, or the path as given when it cannot be resolved (it then matches nothing that exists). */
function realOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function block(reason: string): Verdict {
  return { action: "block", reason };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
