/**
 * Does a shell command reach the internet, judging by its text?
 *
 * Used only in "auto-approve local" mode, to decide which commands are put to
 * the user before they start. It reads names (`curl`, `git push`,
 * `npm install`), so it is a guess, and it is allowed to be: a command that
 * is not recognized runs with the internet switched off (see `sandbox.ts`)
 * and fails there instead of getting out. A miss costs a failed command, not
 * a leak.
 *
 * Two kinds of internet command:
 *  - "download": fetches things (`npm install`, `git pull`). The user may
 *    save an "always allow" for the program and subcommand.
 *  - "publish": can send the user's work or data out (`git push`,
 *    `npm publish`, `ssh`, `curl -d`). Asked every time; nothing is saved.
 *
 * A command of either kind is first looked at for signs that it can do its
 * work on this Mac (`staysOnThisMac`): `npx vitest` where `vitest` is
 * installed in the project, `curl localhost:3000`, `npm ci --offline`. Such a
 * command is local: it runs with the internet off and the user is not asked.
 * If the signs were wrong it fails there, and the model is told how to ask.
 *
 * Pure functions, no I/O: what is installed is asked of the caller (`Local`).
 */

/** Put in front of a command, this asks for the internet: the user is then asked. */
export const INTERNET_MARKER = "PI_DESK_INTERNET=1";

export type Reach =
  | { internet: false }
  | {
      internet: true;
      /** True when some part of the command can send things out. */
      publish: boolean;
      /** What was recognized, for the question shown to the user: "npm install", "git push". */
      names: string[];
      /** What an "always allow" answer would save. Empty when nothing may be saved. */
      rules: string[];
      /** The command carried the marker: the model asked for the internet itself. */
      requested: boolean;
    };

/** What the reading may ask about this Mac. With nothing given, nothing is taken to be installed. */
export interface Local {
  /** Is a program of this name installed in the project (`node_modules/.bin`)? */
  hasBin?: (name: string) => boolean;
}

type Kind = "local" | "download" | "publish";
interface Part {
  kind: Kind;
  /** "npm install", "curl": the program and, where it has them, the subcommand. */
  name: string;
}

/** Programs that only ever talk to other machines, and can send data to them. */
const PUBLISH_PROGRAMS = new Set([
  "ssh", "scp", "sftp", "nc", "ncat", "netcat", "telnet", "ftp", "aws", "gcloud", "gsutil", "az", "vercel", "netlify", "fly", "flyctl", "heroku",
  "firebase", "wrangler", "supabase", "kubectl", "helm", "terraform", "pulumi", "twine",
]);

/** Programs that fetch and have no subcommands worth telling apart. */
const DOWNLOAD_PROGRAMS = new Set(["npx", "bunx", "pnpx", "uvx", "pipx", "ping", "dig", "nslookup", "host", "whois", "traceroute"]);

/** Programs whose subcommand decides. Anything not listed is local. */
const SUBCOMMANDS: Readonly<Record<string, { download: readonly string[]; publish: readonly string[] }>> = {
  git: { download: ["fetch", "pull", "clone", "ls-remote", "submodule"], publish: ["push", "send-email"] },
  npm: {
    download: ["install", "i", "ci", "add", "update", "up", "upgrade", "outdated", "audit", "view", "info", "show", "search", "create", "init", "exec", "x"],
    publish: ["publish", "unpublish", "deprecate", "login", "adduser", "logout", "owner", "access", "dist-tag", "token"],
  },
  pnpm: { download: ["install", "i", "add", "update", "up", "upgrade", "outdated", "audit", "view", "info", "create", "dlx", "fetch"], publish: ["publish", "login", "logout"] },
  yarn: { download: ["install", "add", "up", "upgrade", "outdated", "audit", "info", "create", "dlx"], publish: ["publish", "login", "logout"] },
  bun: { download: ["install", "i", "add", "update", "outdated", "create", "x"], publish: ["publish"] },
  pip: { download: ["install", "download", "index", "search"], publish: [] },
  pip3: { download: ["install", "download", "index", "search"], publish: [] },
  uv: { download: ["add", "sync", "lock", "pip", "tool", "python"], publish: ["publish"] },
  poetry: { download: ["install", "add", "update", "lock"], publish: ["publish"] },
  brew: { download: ["install", "reinstall", "update", "upgrade", "fetch", "tap", "search"], publish: [] },
  cargo: { download: ["install", "add", "fetch", "update", "search", "generate-lockfile"], publish: ["publish", "login", "yank", "owner"] },
  go: { download: ["get", "install", "mod"], publish: [] },
  gem: { download: ["install", "update", "fetch"], publish: ["push"] },
  bundle: { download: ["install", "update"], publish: [] },
  pod: { download: ["install", "update", "repo"], publish: ["trunk"] },
  composer: { download: ["install", "update", "require"], publish: [] },
  docker: { download: ["pull"], publish: ["push", "login"] },
};

/** `gh` commands that only read. Every other `gh` command can change something on GitHub. */
const GH_READ = new Set(["view", "list", "status", "diff", "checks", "watch", "download"]);

/** Words that come before the program and are not it. */
const WRAPPERS = new Set(["sudo", "env", "command", "exec", "time", "nohup", "nice", "caffeinate", "xargs", "builtin"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash"]);
/** Segments that are harmless beside an internet command covered by a saved rule. */
const HARMLESS = new Set(["cd", "pushd", "popd", "true", ":"]);

export function classifyCommand(command: string, local: Local = {}): Reach {
  const requested = hasMarker(command);
  const parts = partsOf(command, local).filter((part) => part.kind !== "local");
  if (parts.length === 0 && !requested) return { internet: false };
  const publish = parts.some((part) => part.kind === "publish");
  const names = unique(parts.map((part) => part.name));
  // A command the model asked the internet for is saved as itself, character for character:
  // what it needs the internet for is not something this file recognized.
  const rules = publish ? [] : requested ? [exactRule(command)] : names;
  return { internet: true, publish, names, rules, requested };
}

/**
 * May this command run with the internet without asking, under `saved` rules?
 *
 * Deliberately narrow. The whole line runs with the internet on, so a saved
 * "npm install" must not carry `npm install && some-script` out with it:
 * every part of the line has to be a saved download or a harmless builtin,
 * and the line must not hide commands inside substitutions.
 *
 * Nor may a part name a program of its own for the saved command to start: a
 * setting in front (`GIT_SSH_COMMAND=… git fetch`), a word like `env` or
 * `sudo` in front, or one of git's options that say what to run (`namesProgram`).
 * The answer was saved for the plain command; anything else is asked about.
 */
export function coveredBySaved(command: string, saved: ReadonlySet<string>): boolean {
  if (saved.has(exactRule(command))) return true;
  if (hasMarker(command) || hasSubstitution(command)) return false;
  const segments = splitSegments(command);
  let internet = false;
  for (const words of segments) {
    const program = programOf(words);
    if (program === null) continue;
    if (SHELLS.has(program.name) || program.prefixed) return false;
    if (program.name === "git" && namesProgram(program.args)) return false;
    const part = classifyWords(program.name, program.args);
    if (part.kind === "publish") return false;
    if (part.kind === "download") {
      if (!saved.has(part.name)) return false;
      internet = true;
    } else if (!HARMLESS.has(program.name)) {
      return false;
    }
  }
  return internet;
}

/**
 * Does this git command say which program to run? `-c name=value` and `--config-env` can set `core.sshCommand`
 * (after `clone` too, where `-c` and `--config` set it for the new repository before it fetches), `--exec-path`
 * says where git's own programs are, and `--upload-pack`, `--receive-pack` and `--exec` (`-u` for `clone`) name
 * the program started at the other end, which for a folder on this Mac is this Mac.
 */
function namesProgram(args: readonly string[]): boolean {
  const clone = plainArgs(gitArgs(args))[0] === "clone";
  return args.some((arg) => /^(-c|--config|--config-env|--exec-path|--upload-pack|--receive-pack|--exec)(=|$)/.test(arg) || (clone && /^-[a-z]*[cu]/.test(arg) && !arg.startsWith("--")));
}

/** The rule that stands for one exact command. */
export function exactRule(command: string): string {
  return `=${command}`;
}

/** How a saved rule is shown to the user. */
export function describeRule(rule: string): string {
  return rule.startsWith("=") ? rule.slice(1) : `${rule} …`;
}

function hasMarker(command: string): boolean {
  return command.trimStart().startsWith(`${INTERNET_MARKER} `);
}

// ---- reading a command line ----------------------------------------------------

function partsOf(command: string, local: Local, depth = 0): Part[] {
  const parts: Part[] = [];
  for (const words of splitSegments(command)) {
    const program = programOf(words);
    if (program === null) continue;
    // `bash -c "…"`: what matters is the command inside.
    const inner = SHELLS.has(program.name) ? program.args[program.args.indexOf("-c") + 1] : undefined;
    if (inner !== undefined && program.args.includes("-c") && depth < 3) parts.push(...partsOf(inner, local, depth + 1));
    else parts.push(classifyWords(program.name, program.args, local));
  }
  // Commands inside `$(…)` and backticks were read as part of a word above. Look again
  // without regard to quotes, so `echo "$(curl …)"` is still seen. This can also see a
  // command where there is none, which only means one question too many.
  if (depth === 0 && hasSubstitution(command)) {
    for (const piece of command.split(/\$\(|[`;&|\n(){}]/)) {
      const program = programOf(piece.trim().split(/\s+/).filter((word) => word !== ""));
      if (program !== null) parts.push(classifyWords(program.name, program.args, local));
    }
  }
  return parts;
}

function hasSubstitution(command: string): boolean {
  let single = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === "\\" && !single) i++;
    else if (ch === "'") single = !single;
    else if (!single && (ch === "`" || ((ch === "$" || ch === "<" || ch === ">") && command[i + 1] === "("))) return true;
  }
  return false;
}

/** Split at `;`, `&&`, `||`, `|`, `&`, newlines and brackets, keeping quoted text whole. Each segment is its words, unquoted. */
function splitSegments(command: string): string[][] {
  const segments: string[][] = [];
  let words: string[] = [];
  let word = "";
  let started = false;
  let quote: "'" | '"' | null = null;
  const endWord = () => {
    if (started) words.push(word);
    word = "";
    started = false;
  };
  const endSegment = () => {
    endWord();
    if (words.length > 0) segments.push(words);
    words = [];
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] as string;
    if (quote !== null) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < command.length) word += command[++i];
      else word += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
    } else if (ch === "\\" && i + 1 < command.length) {
      word += command[++i];
      started = true;
    } else if (ch === " " || ch === "\t") {
      endWord();
    } else if (";&|\n(){}".includes(ch)) {
      endSegment();
    } else {
      word += ch;
      started = true;
    }
  }
  endSegment();
  return segments;
}

/** The program a segment runs, past `VAR=value` settings and words like `sudo`, and whether there were any. */
function programOf(words: readonly string[]): { name: string; args: string[]; prefixed: boolean } | null {
  let i = 0;
  for (; i < words.length; i++) {
    const word = words[i] as string;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) continue;
    if (WRAPPERS.has(baseName(word))) {
      // `env -i`, `xargs -n 1`, `nice -n 5`: skip their own options too.
      while (i + 1 < words.length && (words[i + 1] as string).startsWith("-")) i++;
      continue;
    }
    break;
  }
  const first = words[i];
  if (first === undefined) return null;
  // `prefixed`: something stood in front of the program (a setting or a word like `sudo`).
  return { name: baseName(first), args: words.slice(i + 1), prefixed: i > 0 };
}

function baseName(word: string): string {
  return word.slice(word.lastIndexOf("/") + 1);
}

function classifyWords(program: string, args: readonly string[], local: Local = {}): Part {
  const part = reachOf(program, args);
  return part.kind !== "local" && staysOnThisMac(program, args, local, part.kind) ? { kind: "local", name: part.name } : part;
}

/** Other names for this machine, as a URL or a bare host. `localhost.example.com` and `localhost@example.com` are not. */
const THIS_MAC = /^(https?:\/\/)?(localhost|127\.0\.0\.1|\[::1\])(:\d+)?([/?#]|$)/i;

/**
 * Can this internet command do its work without the internet, by what is written and what is installed?
 * A yes only chooses the sandbox over a question, so a wrong yes costs a failed command, as everywhere here.
 */
function staysOnThisMac(program: string, args: readonly string[], local: Local, kind: Kind): boolean {
  // `curl localhost:3000`: every address named is this machine.
  if (program === "curl" || program === "wget") return args.some((arg) => THIS_MAC.test(arg)) && !args.some((arg) => arg.includes("://") && !THIS_MAC.test(arg));
  // `npx vitest`, `npm exec vitest`: runs what is installed in the project, and fetches only what is not.
  const runs = runnerArgs(program, args);
  if (runs !== null) {
    let i = 0;
    for (; i < runs.length; i++) {
      const arg = runs[i] as string;
      if (arg === "--") {
        i++;
        break;
      }
      if (!arg.startsWith("-")) break;
      if (arg === "--no-install" || arg === "--no" || arg === "--offline") return true; // told not to fetch
      if (/^(-p|--package|-c|--call)(=|$)/.test(arg)) return false; // the program is not the first word
    }
    // A plain name only: a version (`vitest@4`), a scope or a path may be something else than what is installed.
    const name = runs[i];
    return name !== undefined && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && local.hasBin?.(name) === true;
  }
  // `npm ci --offline`, `pip install --no-index`: told to use only what is on this Mac.
  return kind === "download" && Object.hasOwn(SUBCOMMANDS, program) && (args.includes("--offline") || ((program === "pip" || program === "pip3") && args.includes("--no-index")));
}

/** What follows `npx`, `npm exec` and the like: the program to run and its arguments. Null for other commands. */
function runnerArgs(program: string, args: readonly string[]): readonly string[] | null {
  if (program === "npx" || program === "pnpx" || program === "bunx") return args;
  const at = args.findIndex((arg) => !arg.startsWith("-"));
  const sub = args[at];
  return (program === "npm" && (sub === "exec" || sub === "x")) || (program === "bun" && sub === "x") ? args.slice(at + 1) : null;
}

function reachOf(program: string, args: readonly string[]): Part {
  if (PUBLISH_PROGRAMS.has(program)) return { kind: "publish", name: program };
  if (DOWNLOAD_PROGRAMS.has(program)) return { kind: "download", name: program };
  switch (program) {
    case "curl":
      return { kind: curlSends(args) ? "publish" : "download", name: "curl" };
    case "wget":
      return { kind: args.some((arg) => /^--(post-data|post-file|method|body-data|body-file)\b/.test(arg)) ? "publish" : "download", name: "wget" };
    case "rsync":
      // `rsync a/ b/` is a local copy; `host:path` and `rsync://` are not.
      return args.some((arg) => /^rsync:\/\//.test(arg) || /^[^/\s-][^/\s]*:/.test(arg)) ? { kind: "publish", name: "rsync" } : { kind: "local", name: "rsync" };
    case "gh": {
      const [group, verb] = plainArgs(args);
      const name = ["gh", group, verb].filter((word) => word !== undefined).join(" ");
      return { kind: verb !== undefined && GH_READ.has(verb) ? "download" : "publish", name };
    }
    case "python":
    case "python3": {
      // `python -m pip install …` is pip.
      const at = args.indexOf("-m");
      return at !== -1 && args[at + 1] === "pip" ? reachOf("pip", args.slice(at + 2)) : { kind: "local", name: program };
    }
    case "yarn":
      // Plain `yarn` installs.
      if (plainArgs(args).length === 0) return { kind: "download", name: "yarn" };
      break;
  }
  const table = Object.hasOwn(SUBCOMMANDS, program) ? SUBCOMMANDS[program] : undefined;
  if (!table) return { kind: "local", name: program };
  const sub = plainArgs(program === "git" ? gitArgs(args) : args)[0];
  if (sub === undefined) return { kind: "local", name: program };
  if (table.publish.includes(sub)) return { kind: "publish", name: `${program} ${sub}` };
  if (table.download.includes(sub)) return { kind: "download", name: `${program} ${sub}` };
  return { kind: "local", name: `${program} ${sub}` };
}

const plainArgs = (args: readonly string[]): string[] => args.filter((arg) => !arg.startsWith("-"));

/** Drop git's own options that take a value (`-C dir`, `-c name=value`), so the subcommand is the first plain word. */
function gitArgs(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-C" || args[i] === "-c" || args[i] === "--git-dir" || args[i] === "--work-tree") i++;
    else out.push(args[i] as string);
  }
  return out;
}

/** Does this `curl` send a body or use a method that changes things? */
function curlSends(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (/^--(data|data-raw|data-binary|data-urlencode|data-ascii|form|form-string|upload-file|json)(=|$)/.test(arg)) return true;
    if (arg === "-X" || arg === "--request") {
      if (!/^(GET|HEAD)$/i.test(args[i + 1] ?? "")) return true;
    } else if (/^--request=/.test(arg)) {
      if (!/^--request=(GET|HEAD)$/i.test(arg)) return true;
    } else if (/^-[A-Za-z]/.test(arg) && !arg.startsWith("--")) {
      // Short options can be run together: `-sSd @file`, `-XPOST`, `-sSX POST`.
      const at = arg.indexOf("X");
      if (at !== -1) {
        const method = arg.slice(at + 1) || (args[i + 1] ?? "");
        if (!/^(GET|HEAD)$/i.test(method)) return true;
      } else if (/[dFT]/.test(arg.slice(1))) return true;
    }
  }
  return false;
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}
