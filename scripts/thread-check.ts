/**
 * Work that has not reached `dev`: a `thread/*` branch with commits `dev` lacks,
 * and a checkout (a thread's worktree, or the main one) with uncommitted changes.
 * Archiving a thread in Pi Desk only takes it off the list, so this is what
 * catches work a thread left behind.
 *
 *   node scripts/thread-check.ts                 print what it finds
 *   node scripts/thread-check.ts --log <file>    and keep <file> in step (one ACTION line per problem)
 *
 * Work touched in the last day is left out: it is probably still going on.
 * With --log, each problem is appended once as an ACTION line, and a RESOLVED
 * line closes it once it is gone (merged, committed or discarded). The daily
 * release check on the owner's Mac runs it; the morning sync files each open
 * line as a to-do.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PRIVATE_BRANCH } from "./ship.ts";

export const QUIET_MS = 24 * 60 * 60 * 1000;
const PREFIXES = ["pi-desk/unmerged/", "pi-desk/dirty/"];

export interface BranchState {
  name: string;
  /** Commits on it that `dev` lacks. */
  ahead: number;
  lastCommitMs: number;
}

export interface CheckoutState {
  path: string;
  /** Empty when detached. */
  branch: string;
  changed: number;
  /** Newest modification time among the changed files that still exist; 0 when none does. */
  newestChangeMs: number;
}

export interface Problem {
  id: string;
  title: string;
  evidence: string;
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const tilde = (path: string) => (path.startsWith(homedir()) ? `~${path.slice(homedir().length)}` : path);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** What needs the owner, from the state of the repository at `now`. */
export function findProblems(branches: readonly BranchState[], checkouts: readonly CheckoutState[], now: number): Problem[] {
  const problems: Problem[] = [];
  for (const branch of branches) {
    if (!branch.name.startsWith("thread/") || branch.ahead === 0 || now - branch.lastCommitMs < QUIET_MS) continue;
    problems.push({
      id: `pi-desk/unmerged/${branch.name}`,
      title: `Merge ${branch.name} into ${PRIVATE_BRANCH}, or drop it`,
      evidence: `${plural(branch.ahead, "commit")} not on ${PRIVATE_BRANCH}, the last on ${day(branch.lastCommitMs)}`,
    });
  }
  for (const checkout of checkouts) {
    if (checkout.changed === 0 || now - checkout.newestChangeMs < QUIET_MS) continue;
    const name = checkout.branch || basename(checkout.path);
    problems.push({
      id: `pi-desk/dirty/${name.replace(/\s+/g, "-")}`,
      title:
        checkout.branch === PRIVATE_BRANCH
          ? `Move the uncommitted changes on ${PRIVATE_BRANCH} in ${tilde(checkout.path)} to a thread, or discard them`
          : `Commit and merge, or discard, the uncommitted changes in ${tilde(checkout.path)}`,
      evidence: `${plural(checkout.changed, "file")} changed on ${name}${checkout.newestChangeMs > 0 ? `, the newest on ${day(checkout.newestChangeMs)}` : ""}`,
    });
  }
  return problems;
}

/** The ids of this check's ACTION lines in `log` that no RESOLVED line has closed. */
export function openIds(log: string): Set<string> {
  const open = new Set<string>();
  for (const line of log.split("\n")) {
    const [, , level, kindOrId, id] = line.split(" ");
    if (level === "ACTION" && id !== undefined) open.add(id);
    else if (level === "RESOLVED" && kindOrId !== undefined) open.delete(kindOrId);
  }
  return new Set([...open].filter((id) => PREFIXES.some((prefix) => id.startsWith(prefix))));
}

/** The lines to append so that `log` says exactly `problems`: new ones opened, gone ones closed. */
export function logLines(log: string, problems: readonly Problem[], now: Date): string[] {
  const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")} ${now.toTimeString().slice(0, 8)}`;
  const open = openIds(log);
  const current = new Set(problems.map((problem) => problem.id));
  return [
    ...problems.filter((problem) => !open.has(problem.id)).map((problem) => `${stamp} ACTION insight ${problem.id} ${problem.title} | ${problem.evidence}`),
    ...[...open].filter((id) => !current.has(id)).map((id) => `${stamp} RESOLVED ${id} merged, committed or discarded`),
  ];
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

/** Read the repository that `cwd` is in. */
export function readState(cwd: string): { branches: BranchState[]; checkouts: CheckoutState[] } {
  const root = dirname(git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim());
  const branches = git(root, ["for-each-ref", "--format=%(refname:short)", "refs/heads/thread/"])
    .split("\n")
    .filter((name) => name !== "")
    .map((name) => ({
      name,
      ahead: Number(git(root, ["rev-list", "--count", `${PRIVATE_BRANCH}..${name}`]).trim()),
      lastCommitMs: Number(git(root, ["log", "-1", "--format=%ct", name]).trim()) * 1000,
    }));
  const checkouts: CheckoutState[] = [];
  for (const block of git(root, ["worktree", "list", "--porcelain"]).split("\n\n")) {
    const path = /^worktree (.+)$/m.exec(block)?.[1];
    if (path === undefined || /^(bare|prunable)/m.test(block) || !existsSync(path)) continue;
    const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1] ?? "";
    // -z: one entry per path, names as they are. A rename has the old name after it, which is skipped.
    const entries = git(path, ["status", "--porcelain", "-z", "--untracked-files=all"]).split("\0");
    let changed = 0;
    let newestChangeMs = 0;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i] ?? "";
      if (entry.length < 4) continue;
      changed++;
      if (entry[0] === "R" || entry[0] === "C") i++;
      const file = join(path, entry.slice(3));
      if (existsSync(file)) newestChangeMs = Math.max(newestChangeMs, statSync(file).mtimeMs);
    }
    checkouts.push({ path, branch, changed, newestChangeMs });
  }
  return { branches, checkouts };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { branches, checkouts } = readState(process.cwd());
    const problems = findProblems(branches, checkouts, Date.now());
    for (const problem of problems) console.log(`${problem.id}\n    ${problem.title} | ${problem.evidence}`);
    console.log(problems.length === 0 ? `All thread work has reached ${PRIVATE_BRANCH}.` : `${plural(problems.length, "problem")}.`);
    const at = process.argv.indexOf("--log");
    const logFile = at === -1 ? undefined : process.argv[at + 1];
    if (logFile !== undefined) {
      const lines = logLines(existsSync(logFile) ? readFileSync(logFile, "utf8") : "", problems, new Date());
      if (lines.length > 0) appendFileSync(logFile, `${lines.join("\n")}\n`);
    }
  } catch (err) {
    console.error(`thread-check: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
