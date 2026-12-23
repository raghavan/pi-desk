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
const CHECK = new RegExp(
  String.raw`\b(pytest|vitest|jest|mocha|playwright|(npm|pnpm|yarn|bun)\s+(run\s+)?(test|build|lint|typecheck|check|verify)\b|` +
    String.raw`npx\s+(tsc|vitest|eslint|playwright|jest)|tsc\b|cargo\s+(test|build|check)|go\s+(test|build|vet)|make\b|` +
    String.raw`swift\s+(build|test)|xcodebuild|ruff|mypy|pyright|eslint|biome|no-mistakes|unittest|python3?\s+\S*test\S*\.py|(node|bun|deno\s+run|tsx)\s+\S*test\S*\.[cm]?[jt]s\b|` +
    String.raw`node\s+--test|deno\s+(test|check|lint)|mvn\s+\S*(test|verify|compile)|gradlew?\s+\S*(test|build|check)|shellcheck|bash\s+-n)`,
);

export function isCodeFile(path: unknown): boolean {
  return typeof path === "string" && CODE_EXT.test(path);
}

export function isCheckCommand(command: unknown): boolean {
  return typeof command === "string" && CHECK.test(command);
}

/** The check a command runs, in its own words ("npm test"): the last one, when it runs several. */
export function checkName(command: string): string | undefined {
  const last = lastCheck(command);
  return last?.[0].replace(/\s+/g, " ").trim();
}

function lastCheck(command: string): RegExpExecArray | undefined {
  return [...command.matchAll(new RegExp(CHECK.source, "g"))].at(-1);
}

/**
 * Does the exit code of `command` say how its check went? `pipefail` says the
 * shell was told to report a failure anywhere in a pipe; without it a pipe
 * reports its last command only, and `npm test | tail` always ends well.
 *
 *   passed  the command ended well. That is the check's own word unless
 *           something after it could end well in its place (`;`, `||`, `&`).
 *   failed  the command failed. That is the check's own word unless something
 *           after it can fail by itself: `grep` that found nothing, a pipe that
 *           was closed early, a next command after `&&`.
 *
 * Read from the text of the command, so it errs to "unknown".
 */
export function checkOutcome(command: string, ended: "well" | "badly", pipefail: boolean): "passed" | "failed" | "unknown" {
  const check = lastCheck(command);
  if (check === undefined) return "unknown";
  const after = command.slice(check.index + check[0].length).replace(/\d*>&\d+|&>>?/g, " ").trim();
  const piped = /\|/.test(after);
  // A shell started by the command does not inherit `pipefail`.
  const innerShell = /\b(ba|z|da)?sh\s+-\w*c\b/.test(command.slice(0, check.index));
  // It ended badly without `pipefail` only when the pipe's last command did, which the last line looks at.
  if (ended === "well") return (piped && (!pipefail || innerShell)) || /;|\n|\|\||(^|[^&])&([^&]|$)/.test(after) ? "unknown" : "passed";
  return /;|\n|&&|\|\||\|\s*(grep|egrep|rg|head|jq|awk)\b/.test(after) ? "unknown" : "failed";
}
