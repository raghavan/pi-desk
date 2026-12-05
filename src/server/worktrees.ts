/**
 * The few git questions and the one git change Pi Desk makes itself.
 *
 * Questions: is this folder the top of a repository, which branch is checked
 * out, how many files differ from the last commit. The change: `git worktree
 * add`, which gives a thread its own checkout of a repository on its own
 * branch, so two threads working in one repository never touch the same files
 * on disk.
 *
 * Every call runs `git` directly (no shell), with a time limit, and with
 * nothing that could stop to ask a question. Nothing here contacts a remote.
 * Pi Desk never removes a worktree or a branch: that stays with the user.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isBranchName } from "../shared/hub.ts";
import type { FolderFacts } from "../shared/hub.ts";
import { withoutNetwork } from "./reader/no-network.ts";

const GIT_TIMEOUT_MS = 15_000;

/**
 * Pi can write files in a repository, its `.git/config` and hooks included,
 * and git runs what those name (`core.fsmonitor` on a plain `git status`, the
 * `post-checkout` hook on `worktree add`). The server is not behind the
 * permission gate, so git started here must not run them: both are switched
 * off for every call, and the process is started with the network off as the
 * language server is, so whatever a repository still manages to make git run
 * (a filter, say) stays on this machine.
 */
const SAFE = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "--no-pager"];

function runGit(args: readonly string[], timeoutMs: number, done: (error: Error | null, stdout: string, stderr: string) => void): void {
  const launch = withoutNetwork("git", [...SAFE, ...args]);
  execFile(launch.command, launch.args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" } }, (error, stdout, stderr) => done(error, String(stdout), String(stderr)));
}

/** Run git in `dir`. Resolves with its output, or null when it failed for any reason. */
function git(dir: string, args: readonly string[], timeoutMs = GIT_TIMEOUT_MS): Promise<string | null> {
  return new Promise((resolve) => {
    // No optional locks: a status check must not block a git command Pi is running in the same repository.
    runGit(["--no-optional-locks", "-C", dir, ...args], timeoutMs, (error, stdout) => resolve(error ? null : stdout));
  });
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** The branch checked out in `dir`, or a short commit id when none is; undefined when it is not in a repository. */
export async function currentBranch(dir: string): Promise<string | undefined> {
  const branch = (await git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]))?.trim();
  if (branch === undefined || branch === "") return undefined;
  if (branch !== "HEAD") return branch;
  const commit = (await git(dir, ["rev-parse", "--short", "HEAD"]))?.trim();
  return commit ? `(${commit})` : undefined;
}

/** How many files differ from the last commit (changed, added, removed, untracked); undefined when it is not in a repository. */
export async function changedFiles(dir: string): Promise<string[] | undefined> {
  // -z: names as they are (no quoting of spaces or non-ASCII), separated by NUL; a rename is the new name, then the old.
  const status = await git(dir, ["status", "--porcelain", "-z", "--untracked-files=all"]);
  if (status === null) return undefined;
  const files: string[] = [];
  const entries = status.split("\0");
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i] ?? "";
    if (entry.length <= 3) continue;
    files.push(entry.slice(3));
    if (entry[0] === "R" || entry[0] === "C") i++; // the next entry is where it was renamed or copied from
  }
  return files;
}

export async function folderFacts(path: string): Promise<FolderFacts> {
  const facts: FolderFacts = { path, name: basename(path), repo: false };
  const top = (await git(path, ["rev-parse", "--show-toplevel"]))?.trim();
  if (top === undefined || top === "") return { ...facts, worktreeProblem: "Not a git repository, so it is used as it is." };
  const branch = await currentBranch(path);
  if (real(top) !== real(path)) return { ...facts, ...(branch !== undefined ? { branch } : {}), worktreeProblem: "A folder inside a repository, so it is used as it is." };
  // A repository with no commit has nothing to check out a second time.
  if ((await git(path, ["rev-parse", "--verify", "HEAD"])) === null) return { ...facts, worktreeProblem: "The repository has no commit yet, so it is used as it is." };
  return { ...facts, repo: true, ...(branch !== undefined ? { branch } : {}) };
}

/** Where a thread's worktree of `repo` goes: beside the repository, never inside it. */
export function worktreePath(repo: string, topic: string): string {
  return join(dirname(repo), ".worktrees", basename(repo), topic);
}

export class WorktreeError extends Error {
  override readonly name = "WorktreeError";
}

/**
 * Make a worktree of `repo` at `path` on `branch`. A branch that exists is
 * checked out; one that does not is created from what `repo` has checked out
 * now. Returns the real path of the new folder. Throws `WorktreeError` with a
 * message fit to show.
 */
export async function addWorktree(repo: string, path: string, branch: string): Promise<string> {
  if (!isBranchName(branch)) throw new WorktreeError(`"${branch}" cannot be used as a branch name.`);
  if ((await git(repo, ["check-ref-format", "--branch", branch])) === null) throw new WorktreeError(`git does not accept "${branch}" as a branch name.`);
  if (existsSync(path)) throw new WorktreeError(`${path} already exists. Choose another title or branch, or use the folder as it is.`);
  const exists = (await git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])) !== null;
  mkdirSync(dirname(path), { recursive: true });
  // A branch that exists only on a remote is the team's branch: start from it and track it, not from what is checked out here.
  const remotes = exists ? [] : ((await git(repo, ["for-each-ref", "--format=%(refname:short)", `refs/remotes/*/${branch}`])) ?? "").split("\n").filter(Boolean);
  if (remotes.length > 1) throw new WorktreeError(`"${branch}" exists on more than one remote (${remotes.join(", ")}). Make the local branch yourself, then choose it here.`);
  const args = exists ? ["worktree", "add", path, branch] : remotes[0] !== undefined ? ["worktree", "add", "--track", "-b", branch, path, remotes[0]] : ["worktree", "add", "-b", branch, path];
  const done = await new Promise<{ ok: boolean; message: string }>((resolve) => {
    runGit(["-C", repo, ...args], 60_000, (error, _stdout, stderr) => resolve({ ok: !error, message: stderr.trim().split("\n").at(-1) ?? "" }));
  });
  if (!done.ok) {
    // git can fail after it made the folder (a filter, a full disk). Say so: the folder and the branch are then there.
    const left = existsSync(path) ? ` The folder ${path} was made and is left as it is.` : "";
    throw new WorktreeError(
      exists && /already (checked out|used by worktree)/.test(done.message)
        ? `The branch "${branch}" is already checked out in another folder. Choose another branch.`
        : `git could not make the worktree${done.message ? `: ${done.message}` : "."}${left}`,
    );
  }
  return real(path);
}
