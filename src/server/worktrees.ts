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
 *
 * `runGit` is the one way the server starts git, here and for the reader's
 * list of files (`reader/file-list.ts`).
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isBranchName } from "../shared/hub.ts";
import type { FolderFacts } from "../shared/hub.ts";
import { SANDBOX_EXEC } from "./reader/no-network.ts";

const GIT_TIMEOUT_MS = 15_000;

/**
 * Pi can write files in a repository, its `.git/config`, `.gitattributes` and
 * hooks included, and git runs the programs those name: `core.fsmonitor` on a
 * plain `git status` or `git ls-files`, a `clean` filter when a file's time
 * changed, the `post-checkout` hook on `worktree add`. The server is not
 * behind the permission gate, so git started here must run none of them.
 *
 * Two layers. These settings switch off what git has a switch for: the
 * fsmonitor program, hooks, the pager, an external diff program, credential
 * helpers and password prompts. A filter has no switch, so on a Mac the
 * sandbox below is what stops it; elsewhere the settings are all there is.
 */
const SAFE = [
  "--no-pager",
  "-c", "core.fsmonitor=false",
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.pager=cat",
  "-c", "diff.external=",
  "-c", "credential.helper=",
  "-c", "core.askPass=",
];

/**
 * Git LFS is set up as a filter that must succeed, and no filter can run in
 * the sandbox (git starts each through a shell). Left as it is, every question
 * about a repository that uses LFS would fail once a file's time changed, and
 * so would `worktree add`. Set aside, the questions are answered (a file is
 * compared as it is on disk, so a changed one still counts as changed), and a
 * new worktree is made with LFS's small pointer files in place of the large
 * ones: `git lfs checkout` in that folder fetches them from the repository.
 */
const NO_LFS = ["-c", "filter.lfs.clean=", "-c", "filter.lfs.smudge=", "-c", "filter.lfs.process=", "-c", "filter.lfs.required=false"];

const SAFE_ENV = { GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", GIT_SSH_COMMAND: "false", GIT_PAGER: "cat" };

/** Where git itself is: the program, and the folder of its own helper programs. */
export interface GitPrograms {
  command: string;
  helpers: string;
}

/**
 * The sandbox profile for one git call on a Mac, in Apple's profile language (later rules win).
 * No network. No writing, except to `write` (for `worktree add`: the repository's `.git` and the new folder).
 * No starting of any program but git's own, so a program a repository names (a filter, fsmonitor, a hook) cannot run.
 */
export function gitProfile(programs: GitPrograms, write: readonly string[] = []): string {
  const writable = ['(literal "/dev/null")', ...write.map((path) => `(subpath ${quote(path)})`)];
  const runnable = `(literal ${quote(programs.command)}) (subpath ${quote(programs.helpers)})`;
  return ["(version 1)", "(allow default)", "(deny network*)", "(deny file-write*)", `(allow file-write* ${writable.join(" ")})`, "(deny process-exec*)", `(allow process-exec* ${runnable})`].join("\n");
}

/** A string in the profile language. */
function quote(text: string): string {
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

let found: Promise<GitPrograms | null> | undefined;

/**
 * Find git once. `git --exec-path` only prints a folder (it reads no repository), and that folder holds git
 * itself: running that one skips the `/usr/bin/git` stand-in, which would have to start a second program.
 */
function gitPrograms(): Promise<GitPrograms | null> {
  found ??= new Promise((resolve) => {
    execFile("git", ["--exec-path"], { cwd: "/", timeout: GIT_TIMEOUT_MS }, (error, stdout) => {
      try {
        if (error) return resolve(null);
        const helpers = realpathSync(String(stdout).trim());
        resolve({ command: realpathSync(join(helpers, "git")), helpers });
      } catch {
        resolve(null);
      }
    });
  });
  // Not found is not remembered: git may be installed while the server runs.
  void found.then((programs) => {
    if (programs === null) found = undefined;
  });
  return found;
}

export interface GitRun {
  timeoutMs?: number;
  maxBuffer?: number;
  /** Folders this call may write to. Without it git may write nowhere: every call but `worktree add` only asks. */
  write?: readonly string[];
}

/** Start git with the settings above, and on a Mac inside the sandbox. The only way the server starts git. */
export function runGit(args: readonly string[], run: GitRun, done: (error: Error | null, stdout: string, stderr: string) => void, platform: NodeJS.Platform = process.platform): void {
  const options = { timeout: run.timeoutMs ?? GIT_TIMEOUT_MS, maxBuffer: run.maxBuffer ?? 4 * 1024 * 1024, env: { ...process.env, ...SAFE_ENV } };
  const finish = (error: Error | null, stdout: unknown, stderr: unknown) => done(error, String(stdout), String(stderr));
  const safe = [...SAFE, ...NO_LFS, ...args];
  if (platform !== "darwin" || !existsSync(SANDBOX_EXEC)) return void execFile("git", safe, options, finish);
  void gitPrograms().then((programs) => {
    // On a Mac git runs in the sandbox or not at all.
    if (programs === null) return done(new Error("git was not found."), "", "");
    execFile(SANDBOX_EXEC, ["-p", gitProfile(programs, run.write ?? []), programs.command, ...safe], options, finish);
  });
}

/** Run git in `dir`. Resolves with its output, or null when it failed for any reason. */
function git(dir: string, args: readonly string[], timeoutMs = GIT_TIMEOUT_MS, maxBuffer?: number): Promise<string | null> {
  return new Promise((resolve) => {
    // No optional locks: a status check must not block a git command Pi is running in the same repository.
    runGit(["--no-optional-locks", "-C", dir, ...args], { timeoutMs, ...(maxBuffer !== undefined ? { maxBuffer } : {}) }, (error, stdout) => resolve(error ? null : stdout));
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
  // Room for a long answer (thousands of new files): one that does not fit would read as "not a repository".
  const status = await git(dir, ["status", "--porcelain", "-z", "--untracked-files=all"], GIT_TIMEOUT_MS, 64 * 1024 * 1024);
  if (status === null) return undefined;
  const files: string[] = [];
  const entries = status.split("\0");
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i] ?? "";
    if (entry.length <= 3) continue;
    files.push(entry.slice(3));
    // The next entry is where it was renamed or copied from, whether git saw that in what is staged (first letter) or in the folder (second).
    if (entry[0] === "R" || entry[0] === "C" || entry[1] === "R" || entry[1] === "C") i++;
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
  // The one call that writes: to the repository's own `.git` (the branch, the list of worktrees) and the new folder.
  const gitDir = (await git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]))?.trim();
  if (gitDir === undefined || gitDir === "") throw new WorktreeError("git could not make the worktree: this is not a git repository.");
  const write = [real(gitDir), join(real(dirname(path)), basename(path))];
  const done = await new Promise<{ ok: boolean; message: string }>((resolve) => {
    runGit(["-C", repo, ...args], { timeoutMs: 60_000, write }, (error, _stdout, stderr) => resolve({ ok: !error, message: stderr.trim().split("\n").at(-1) ?? "" }));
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
