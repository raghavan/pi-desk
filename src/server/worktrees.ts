/**
 * The few git questions Pi Desk asks itself: which branch is checked out in a
 * folder, and which files differ from the last commit. A thread may work in a
 * worktree (a second checkout of a repository on a branch of its own), and
 * these are what the page shows about it.
 *
 * Every call runs `git` directly (no shell), with a time limit, and with
 * nothing that could stop to ask a question. Nothing here contacts a remote,
 * and nothing here changes a repository: Pi Desk never makes or removes a
 * worktree or a branch. That stays with the user.
 *
 * `runGit` is the one way the server starts git, here and for the reader's
 * list of files (`reader/file-list.ts`).
 */
import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { SANDBOX_EXEC } from "./reader/no-network.ts";

const GIT_TIMEOUT_MS = 15_000;

/**
 * Pi can write files in a repository, its `.git/config`, `.gitattributes` and
 * hooks included, and git runs the programs those name: `core.fsmonitor` on a
 * plain `git status` or `git ls-files`, a `clean` filter when a file's time
 * changed. The server is not behind the permission gate, so git started here
 * must run none of them.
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
 * about a repository that uses LFS would fail once a file's time changed. Set
 * aside, the questions are answered: a file is compared as it is on disk, so a
 * changed one still counts as changed.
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
 * No network. No writing: every call only asks.
 * No starting of any program but git's own, so a program a repository names (a filter, fsmonitor, a hook) cannot run.
 */
export function gitProfile(programs: GitPrograms): string {
  const runnable = `(literal ${quote(programs.command)}) (subpath ${quote(programs.helpers)})`;
  return ["(version 1)", "(allow default)", "(deny network*)", "(deny file-write*)", '(allow file-write* (literal "/dev/null"))', "(deny process-exec*)", `(allow process-exec* ${runnable})`].join("\n");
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
    execFile(SANDBOX_EXEC, ["-p", gitProfile(programs), programs.command, ...safe], options, finish);
  });
}

/** Run git in `dir`. Resolves with its output, or null when it failed for any reason. */
function git(dir: string, args: readonly string[], timeoutMs = GIT_TIMEOUT_MS, maxBuffer?: number): Promise<string | null> {
  return new Promise((resolve) => {
    // No optional locks: a status check must not block a git command Pi is running in the same repository.
    runGit(["--no-optional-locks", "-C", dir, ...args], { timeoutMs, ...(maxBuffer !== undefined ? { maxBuffer } : {}) }, (error, stdout) => resolve(error ? null : stdout));
  });
}

/** Ask git something in `dir` (see `runGit` for what it may not do). Null when it failed. */
export function ask(dir: string, args: readonly string[]): Promise<string | null> {
  return git(dir, args);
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
