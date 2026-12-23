/**
 * What counts as code and what counts as a check of it. The verify gate asks
 * whether a check ran after the last edit (`pi-extension/verify-gate.ts`), and
 * the receipt line says how it went (`server/receipt.ts`).
 */

/** Set in the details of a `bash` result whose command ran with `pipefail`. Kept in the session file with the result. */
export const PIPEFAIL_DETAIL = "piDeskPipefail";

/** Files whose change can break a build or a test. Docs and data are left alone. */
const CODE_EXT = /\.(py|ts|tsx|js|jsx|mjs|cjs|sh|swift|go|rs|java|kt|rb|c|h|cc|cpp|hpp|sql|vue|svelte)$/i;

/** Commands that check code. The same list the session miner (`pi-session-miner/mine.py`) counts, plus a few runners. */
const TOOL =
  String.raw`(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|build|lint|typecheck|check|verify)\b|` +
  String.raw`(?:pytest|vitest|jest|mocha|playwright|tsc|make|xcodebuild|ruff|mypy|pyright|eslint|biome|no-mistakes|unittest|shellcheck)(?![\w./-])|` +
  String.raw`cargo\s+(?:test|build|check)\b|go\s+(?:test|build|vet)\b|swift\s+(?:build|test)\b|` +
  String.raw`python[\d.]*\s+\S{0,200}test\S{0,200}\.py\b|(?:node|bun|deno\s+run|tsx)\s+\S{0,200}test\S{0,200}\.[cm]?[jt]s\b|` +
  String.raw`node\s+--test\b|deno\s+(?:test|check|lint)\b|mvn\s+\S{0,200}(?:test|verify|compile)\b|gradlew?\s+\S{0,200}(?:test|build|check)\b|bash\s+-n\b)`;

/** Where a command starts: at the front, after another one, or in the quotes of `sh -c`. */
const START = String.raw`(?:^|[;&|({\n${"`"}]|\b(?:then|do|else|if|while|until)\s|\s-exec\s|\b(?:ba|z|da)?sh\s+-\w{0,9}c\s+["'])`;
/** What may stand in front of the tool in its own command: `!`, `CI=1`, `npx`, `timeout 60`, `python3 -m`, a folder. */
const LEAD =
  String.raw`[^\S\n]*(?:(?:!|\w+=\S*|npx|bunx|(?:pnpm|yarn|npm|bun)[^\S\n]+(?:exec|dlx|x)|(?:uv|poetry|pipenv)[^\S\n]+run|\S{0,200}python[\d.]*(?:[^\S\n]+-[A-Zbdqsuv](?:[^\S\n]+[^\s-]\S*)?){0,5}[^\S\n]+-m|` +
  String.raw`time|env|exec|command|nohup|nice|caffeinate|xargs|timeout[^\S\n]+[\d.]+[smh]?)[^\S\n]+(?:-[\w-]+(?:=\S*)?[^\S\n]+(?:\d+[^\S\n]+)?)*)*(?:[\w.~$@-]*\/)*`;

/** A tool's name counts only where a command starts: `grep vitest package.json` checks nothing. */
const CHECK = new RegExp(String.raw`${START}(?<lead>${LEAD})(?<check>${TOOL})(?!\s+(?:--version|--help|install|init)\b)`, "g");

export function isCodeFile(path: unknown): boolean {
  return typeof path === "string" && CODE_EXT.test(path);
}

/**
 * A command without the text it only passes on: quoted words, a commit message, an `echo`, a comment, a
 * here-document. "npm test passes" in a commit message is not a test that ran, and a `;` in it ends no command.
 * Quotes that hold commands stay: those of `sh -c`, and those with a `$(…)` in them.
 */
function withoutText(command: string): string {
  return withoutQuoted(command.replace(/(?<!<)<<-?[^\S\n]*(['"]?)([A-Za-z_]\w{0,99})\1([^\n]*)\n(?:(?:[^]*?\n)??[\t ]*\2(?=\s|$)|[^]*$)/g, " $3"));
}

const QUOTED = String.raw`"(?:[^"\\]|\\[^])*"|'[^']*'`;
const TEXT = new RegExp(String.raw`(?<said>\s-[a-zA-Z]{0,9}m|\s--(?:message|body|title|notes)|\b(?:echo|printf))[ =]*(?:${QUOTED})|(?<shell>\b(?:ba|z|da)?sh\s+-\w{0,9}c\s+)?(?<quoted>${QUOTED})|(?<![^\s;|&(])#[^\n]*|\\[^]`, "g");

function withoutQuoted(command: string): string {
  return command.replace(TEXT, (all: string, ...rest: unknown[]) => {
    const { said, shell, quoted } = rest.at(-1) as Record<string, string | undefined>;
    if (said !== undefined) return `${said} _`;
    if (quoted !== undefined) {
      if (shell !== undefined) return `${shell}${quoted[0]}${withoutQuoted(quoted.slice(1, -1))}${quoted[0]}`;
      return quoted[0] === '"' && /\$\(|`/.test(quoted) ? quoted : "_";
    }
    return all[0] === "#" ? "" : all === "\\\n" ? " " : all;
  });
}

export function isCheckCommand(command: unknown): boolean {
  return typeof command === "string" && lastCheck(withoutText(command)) !== undefined;
}

/** The check a command runs, in its own words ("npm test"): the last one, when it runs several. */
export function checkName(command: string): string | undefined {
  return lastCheck(withoutText(command))?.name.replace(/\s+/g, " ").trim();
}

/** The last check, and the text on both sides of it. */
function lastCheck(command: string): { name: string; before: string; after: string } | undefined {
  const last = [...command.matchAll(CHECK)].at(-1);
  if (last === undefined) return undefined;
  const name = last.groups!["check"]!;
  const end = last.index + last[0].length;
  return { name, before: command.slice(0, end - name.length), after: command.slice(end) };
}

/**
 * Does the exit code of `command` say how its check went? `pipefail` says the
 * shell was told to report a failure anywhere in a pipe; without it a pipe
 * reports its last command only, and `npm test | tail` always ends well.
 *
 *   passed  the command ended well. That is the check's own word unless
 *           something after it could end well in its place (`;`, `||`, `&`),
 *           or it may not have run, or its word was turned round or lost
 *           (`test -d dist || npm run build`, `! npm test`, `export X=$(npm test)`).
 *   failed  the command failed. That is the check's own word unless something
 *           after it can fail by itself: `grep` that found nothing, a pipe that
 *           was closed early, a next command after `&&`.
 *
 * Read from the text of the command, so it errs to "unknown".
 */
export function checkOutcome(given: string, ended: "well" | "badly", pipefail: boolean): "passed" | "failed" | "unknown" {
  const command = withoutText(given);
  const check = lastCheck(command);
  if (check === undefined) return "unknown";
  if (/\|\||(^|[^\w$])!\s+\S*\s*$|\$\([^)]*$/.test(check.before) || check.before.split("`").length % 2 === 0) return "unknown";
  const after = check.after.replace(/\d*>&\d+|&>>?/g, " ").trim();
  const piped = /\|/.test(after);
  // A shell started by the command does not inherit `pipefail`.
  const innerShell = /\b(ba|z|da)?sh\s+-\w*c\b/.test(check.before);
  // It ended badly without `pipefail` only when the pipe's last command did, which the last line looks at.
  if (ended === "well") return (piped && (!pipefail || innerShell)) || /;|\n|\|\||(^|[^&])&([^&]|$)/.test(after) ? "unknown" : "passed";
  return /;|\n|&&|\|\||\|\s*(grep|egrep|rg|head|jq|awk)\b/.test(after) ? "unknown" : "failed";
}
