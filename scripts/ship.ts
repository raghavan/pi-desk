/**
 * Publishes the work on the private `dev` branch to the public `main` as one
 * commit, which starts the release (.github/workflows/release.yml).
 *
 *   npm run ship          from any folder of the repository
 *
 * How work flows:
 *   thread/<name>   each thread's own branch and worktree, started from `dev`
 *   dev             local only, never pushed: approved threads merge here, with all their commits
 *   main            the public branch: it only ever gets the commits this script makes
 *
 * The commit is a snapshot: its files are exactly `dev`'s, its one parent is
 * `origin/main`. So nothing is replayed and nothing can conflict, and shipping
 * again later carries only what changed since. The commits on `dev`, their
 * messages, times and branch names stay on this Mac.
 *
 * Its message is written here, unique per commit: the date, a number counting
 * that day's ships on `main`, and where the change is, e.g.
 *   Update 2026-12-15 #2: src/client, src/server, test
 *
 * What ships is `dev` as committed, whatever the folder it is run from has
 * checked out or left uncommitted. The type check and tests run in a fresh
 * checkout of that commit (under `.worktrees/`, removed afterwards), so the
 * folders threads work in are never touched. Run by hand, or on a schedule
 * by a launchd job on the maintainer's Mac.
 *
 * It stops, changing nothing, when: `main` is checked out somewhere (its files would go
 * stale); local `main` has commits that are in neither `dev` nor `origin/main`
 * (they would be lost); `origin/main` has changes `dev` lacks (a merged pull
 * request: `git merge origin/main` into `dev` first); there is nothing to
 * ship (exit 0); or the type check and tests fail.
 *
 * The git hooks hold the other end (scripts/git-guard.ts): no commit on
 * `main`, no push of `dev` or `thread/*`, and a push to `main` only from here.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, realpathSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PUBLIC_BRANCH = "main";
export const PRIVATE_BRANCH = "dev";
const REMOTE = "origin";
const UPSTREAM = `refs/remotes/${REMOTE}/${PUBLIC_BRANCH}`;

/** One changed file, from `git diff --numstat`. A binary file has no line counts. */
export interface Change {
  path: string;
  added: number;
  deleted: number;
}

/** The local date, YYYY-MM-DD. */
export function localDate(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** The number of the next ship on `date`: one above the highest already on main that day. */
export function nextSequence(subjects: readonly string[], date: string): number {
  const pattern = new RegExp(`^Update ${date} #(\\d+)\\b`);
  let highest = 0;
  for (const subject of subjects) {
    const match = pattern.exec(subject);
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  return highest + 1;
}

/** Where a file is, coarse enough to read at a glance: `src/client` for src/client/view/App.tsx, `test` for test/a.test.ts. */
export function areaOf(path: string): string {
  const parts = path.split("/");
  return parts.length >= 3 ? `${parts[0]}/${parts[1]}` : parts[0]!;
}

/** The message of a ship commit. */
export function shipMessage(changes: readonly Change[], date: string, sequence: number): string {
  const areas = [...new Set(changes.map((change) => areaOf(change.path)))].sort();
  const shown = areas.length > 5 ? `${areas.slice(0, 5).join(", ")} and ${areas.length - 5} more` : areas.join(", ");
  const added = changes.reduce((sum, change) => sum + change.added, 0);
  const deleted = changes.reduce((sum, change) => sum + change.deleted, 0);
  const count = `${changes.length} ${changes.length === 1 ? "file" : "files"} changed, +${added} -${deleted}.`;
  const files = changes.slice(0, 50).map((change) => `- ${change.path}`);
  if (changes.length > 50) files.push(`- and ${changes.length - 50} more`);
  return `Update ${date} #${sequence}: ${shown}\n\n${count}\n\n${files.join("\n")}\n`;
}

/** `git diff --numstat -z --no-renames` output, read. */
export function parseNumstat(out: string): Change[] {
  return out
    .split("\0")
    .filter(Boolean)
    .map((row) => {
      const [added = "-", deleted = "-", ...path] = row.split("\t");
      return { path: path.join("\t"), added: added === "-" ? 0 : Number(added), deleted: deleted === "-" ? 0 : Number(deleted) };
    });
}

export interface ShipOptions {
  /** Any folder of the repository. Its own branch and uncommitted changes do not matter: what ships is the `dev` branch as committed. */
  cwd: string;
  now?: Date;
  /** The type check and tests, run in a fresh checkout of `dev`; throws when they fail. */
  check: (checkout: string) => void;
  /** Hide git's push output (for tests). */
  quiet?: boolean;
}

/** `dev` has the same files as the public main: not a failure, just nothing to do. */
export class NothingToShip extends Error {}

export function ship(options: ShipOptions): { sha: string; message: string } {
  const run = (cwd: string, args: string[], input?: string): string => execFileSync("git", args, { cwd, encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"] }).trim();
  const git = (args: string[], input?: string): string => run(options.cwd, args, input);
  const ok = (args: string[]): boolean => spawnSync("git", args, { cwd: options.cwd, stdio: "ignore" }).status === 0;
  const dev = `refs/heads/${PRIVATE_BRANCH}`;

  if (!ok(["rev-parse", "-q", "--verify", dev])) throw new Error(`There is no ${PRIVATE_BRANCH} branch. Make it once from main: git branch ${PRIVATE_BRANCH} main.`);
  const checkedOut = git(["worktree", "list", "--porcelain"]).split("\n").some((line) => line === `branch refs/heads/${PUBLIC_BRANCH}`);
  if (checkedOut) throw new Error(`${PUBLIC_BRANCH} is checked out in a worktree (git worktree list). Switch it to ${PRIVATE_BRANCH} or another branch: ship moves ${PUBLIC_BRANCH} and its files would go stale.`);

  git(["fetch", "-q", REMOTE, PUBLIC_BRANCH]);
  if (!ok(["rev-parse", "-q", "--verify", UPSTREAM])) throw new Error(`${REMOTE} has no ${PUBLIC_BRANCH} branch.`);
  const upstream = git(["rev-parse", UPSTREAM]);
  const head = git(["rev-parse", dev]); // fixed now: commits made to dev while the tests run wait for the next ship

  if (ok(["rev-parse", "-q", "--verify", `refs/heads/${PUBLIC_BRANCH}`])) {
    const stranded = git(["rev-list", "--count", `refs/heads/${PUBLIC_BRANCH}`, "--not", upstream, head]);
    if (stranded !== "0") throw new Error(`Local ${PUBLIC_BRANCH} has ${stranded} commit(s) in neither ${PRIVATE_BRANCH} nor ${REMOTE}/${PUBLIC_BRANCH}. Merge ${PUBLIC_BRANCH} into ${PRIVATE_BRANCH} first, so they are not lost.`);
  }

  // dev must already hold everything on the public main: either main is in its history (the
  // first time, or after `git merge origin/main`), or main's files are those of a dev commit (an earlier ship).
  const upstreamTree = git(["rev-parse", `${upstream}^{tree}`]);
  const covered = ok(["merge-base", "--is-ancestor", upstream, head]) || git(["log", "--format=%T", head]).split("\n").includes(upstreamTree);
  if (!covered) throw new Error(`${REMOTE}/${PUBLIC_BRANCH} has changes ${PRIVATE_BRANCH} lacks (a merged pull request?). Run git merge ${REMOTE}/${PUBLIC_BRANCH} on ${PRIVATE_BRANCH}, then ship again.`);

  const tree = git(["rev-parse", `${head}^{tree}`]);
  if (tree === upstreamTree) throw new NothingToShip(`Nothing to ship: ${PRIVATE_BRANCH} has the same files as ${REMOTE}/${PUBLIC_BRANCH}.`);

  // A checkout of exactly what ships, apart from the folders threads work in, under the repository's
  // .worktrees/ (ignored). It links the repository's node_modules, as thread worktrees do: Node would
  // find them from a parent folder, but the pi-desk command looks for node_modules in its own folder.
  const top = dirname(realpathSync(resolve(options.cwd, git(["rev-parse", "--git-common-dir"]))));
  const checkout = join(top, ".worktrees", `ship-${process.pid}-${Date.now()}`);
  git(["worktree", "add", "-q", "--detach", checkout, head]);
  try {
    const modules = join(top, "node_modules");
    if (existsSync(modules)) symlinkSync(modules, join(checkout, "node_modules"));
    options.check(checkout);

    const changes = parseNumstat(execFileSync("git", ["diff", "--numstat", "-z", "--no-renames", upstream, head], { cwd: checkout, encoding: "utf8" }));
    const date = localDate(options.now ?? new Date());
    const subjects = git(["log", "--format=%s", "-n", "500", upstream]).split("\n");
    const message = shipMessage(changes, date, nextSequence(subjects, date));
    const sha = git(["commit-tree", tree, "-p", upstream, "-F", "-"], message);

    // From the checkout, so dev's hooks run. They let this push through (PI_DESK_SHIP) and skip the tests just run (PI_DESK_SKIP_TESTS).
    const push = spawnSync("git", ["push", REMOTE, `${sha}:refs/heads/${PUBLIC_BRANCH}`], {
      cwd: checkout,
      stdio: options.quiet ? "pipe" : "inherit",
      encoding: "utf8",
      env: { ...process.env, PI_DESK_SHIP: "1", PI_DESK_SKIP_TESTS: "1" },
    });
    if (push.status !== 0) throw new Error(`The push failed${options.quiet ? `: ${push.stderr.trim()}` : " (see above)"}. Nothing was changed locally.`);
    // The reference-transaction hook lets main move only for ship.
    execFileSync("git", ["update-ref", `refs/heads/${PUBLIC_BRANCH}`, sha], { cwd: options.cwd, stdio: "ignore", env: { ...process.env, PI_DESK_SHIP: "1" } });
    return { sha, message };
  } finally {
    spawnSync("git", ["worktree", "remove", "--force", checkout], { cwd: options.cwd, stdio: "ignore" });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { sha, message } = ship({
      cwd: process.cwd(),
      check: (cwd) => {
        console.log("  Type check and tests…");
        for (const script of ["typecheck", "test"]) {
          if (spawnSync("npm", ["run", "--silent", script], { cwd, stdio: "inherit" }).status !== 0) throw new Error(`npm run ${script} failed: nothing was shipped.`);
        }
      },
    });
    console.log(`\n  Shipped ${sha.slice(0, 7)}: ${message.split("\n")[0]}`);
  } catch (err) {
    if (err instanceof NothingToShip) {
      console.log(`  ${err.message}`);
      process.exit(0);
    }
    console.error(`ship: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
