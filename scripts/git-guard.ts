/**
 * Keeps the public `main` to the commits `npm run ship` makes (scripts/ship.ts),
 * and the private branches private. Run by the git hooks:
 *
 *   node scripts/git-guard.ts commit    pre-commit, pre-merge-commit: no commit on main
 *   node scripts/git-guard.ts push      pre-push (reads git's stdin): what may be pushed
 *
 * A push may not carry `dev` or a `thread/*` branch, under any name. A push to
 * `main` must come from ship (PI_DESK_SHIP=1) and add exactly one commit on
 * top of what is there. `PI_DESK_SHIP=1` also lets a commit on main through,
 * for a repair by hand. Other branches and tags pass.
 *
 * The `reference-transaction` hook (plain sh, in .githooks) covers what makes
 * no commit: no git command but ship may move local main (reset, branch -f, a
 * fast-forward, cherry-pick), and --no-verify does not skip it.
 *
 * These guard against slips, not against someone set on it: git can be told
 * to run no hooks at all (-c core.hooksPath=/dev/null).
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PRIVATE_BRANCH, PUBLIC_BRANCH } from "./ship.ts";

const ZERO_SHA = /^0+$/;

/** Is this a branch that must never leave this Mac? */
export function isPrivate(ref: string): boolean {
  const name = ref.replace(/^refs\/heads\//, "");
  return name === PRIVATE_BRANCH || name.startsWith("thread/");
}

/** Why a commit on `branch` is refused, or null. */
export function commitProblem(branch: string, env: NodeJS.ProcessEnv): string | null {
  if (branch !== PUBLIC_BRANCH || env["PI_DESK_SHIP"] === "1") return null;
  return `${PUBLIC_BRANCH} only gets the commits npm run ship makes. Commit on ${PRIVATE_BRANCH} or a thread/<name> branch instead (git switch ${PRIVATE_BRANCH}).`;
}

/**
 * Why a push is refused: one reason per refused ref. `lines` are git's pre-push
 * input, `<local ref> <local sha> <remote ref> <remote sha>`. `oneOnTop(local, remote)`
 * says whether `local` is exactly one commit whose only parent is `remote`.
 */
export function pushProblems(lines: readonly string[], env: NodeJS.ProcessEnv, oneOnTop: (local: string, remote: string) => boolean): string[] {
  const problems: string[] = [];
  for (const line of lines) {
    const [localRef = "", localSha = "", remoteRef = "", remoteSha = ""] = line.trim().split(/\s+/);
    if (localSha === "" || ZERO_SHA.test(localSha)) continue; // a deletion
    if (isPrivate(localRef) || isPrivate(remoteRef)) {
      problems.push(`${remoteRef}: ${PRIVATE_BRANCH} and thread/* branches stay on this Mac. Publish with npm run ship.`);
      continue;
    }
    if (remoteRef !== `refs/heads/${PUBLIC_BRANCH}`) continue;
    if (env["PI_DESK_SHIP"] !== "1") problems.push(`${remoteRef}: ${PUBLIC_BRANCH} is published only by npm run ship.`);
    else if (ZERO_SHA.test(remoteSha) || !oneOnTop(localSha, remoteSha)) problems.push(`${remoteRef}: a push to ${PUBLIC_BRANCH} must add exactly one commit on top of it.`);
  }
  return problems;
}

function gitOut(args: string[]): string | null {
  const result = spawnSync("git", args, { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  let problems: string[];
  if (mode === "commit") {
    const problem = commitProblem(gitOut(["symbolic-ref", "--short", "-q", "HEAD"]) ?? "", process.env);
    problems = problem ? [problem] : [];
  } else if (mode === "push") {
    const lines = readFileSync(0, "utf8").split("\n").filter((line) => line.trim() !== "");
    problems = pushProblems(lines, process.env, (local, remote) => gitOut(["rev-list", "--parents", "-n", "1", local]) === `${local} ${remote}`);
  } else {
    console.error(`git-guard: unknown mode ${mode ?? "(none)"}. Use commit or push.`);
    process.exit(2);
  }
  for (const problem of problems) console.error(`git-guard: ${problem}`);
  process.exit(problems.length > 0 ? 1 : 0);
}
