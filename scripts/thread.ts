/**
 * Start a thread's own checkout: a worktree on a new branch `thread/<name>`, made from `dev`.
 *
 *   npm run thread <name>     from any folder of the repository
 *
 * It goes in `.worktrees/<name>` of the main checkout, with the main checkout's
 * `node_modules` linked in, so the checks run there at once. A fork of a thread
 * keeps its parent's worktree and does not run this. When the work is done it is
 * merged into `dev` (the git guard takes nothing else there), and
 * `scripts/thread-check.ts` reports a branch left unmerged or a checkout left dirty.
 */
import { spawnSync } from "node:child_process";
import { existsSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PRIVATE_BRANCH } from "./ship.ts";

/** Why `name` cannot be a thread's name, or null. */
export function nameProblem(name: string | undefined): string | null {
  if (name === undefined || name === "") return "name the thread: npm run thread <name>, e.g. npm run thread fix-sidebar-width";
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) return `"${name}" is not a short kebab-case name (letters, digits and dashes), e.g. fix-sidebar-width`;
  return null;
}

function git(cwd: string, args: string[]): { ok: boolean; out: string } {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  return { ok: result.status === 0, out: `${result.stdout}${result.stderr}`.trim() };
}

/** Make the worktree. Returns its folder; throws with a message for the user. */
export function startThread(name: string | undefined, cwd: string): string {
  const problem = nameProblem(name);
  if (problem !== null || name === undefined) throw new Error(problem ?? "no name");
  const common = git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (!common.ok) throw new Error("run it from a folder of the Pi Desk repository");
  const root = dirname(common.out);
  const branch = `thread/${name}`;
  const folder = join(root, ".worktrees", name);
  if (git(root, ["rev-parse", "-q", "--verify", `refs/heads/${branch}`]).ok) {
    throw new Error(`${branch} already exists. Work in its worktree (git worktree list), or pick another name.`);
  }
  if (existsSync(folder)) throw new Error(`${folder} already exists. Pick another name.`);
  const add = git(root, ["worktree", "add", "-q", "-b", branch, folder, PRIVATE_BRANCH]);
  if (!add.ok) throw new Error(`git worktree add failed: ${add.out}`);
  if (existsSync(join(root, "node_modules"))) symlinkSync(join(root, "node_modules"), join(folder, "node_modules"));
  return folder;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const folder = startThread(process.argv[2], process.cwd());
    console.log(`Worktree ready on thread/${process.argv[2]}, from ${PRIVATE_BRANCH}:\n  ${folder}\nWork, commit and run the checks there; then merge it into ${PRIVATE_BRANCH} from the main checkout.`);
  } catch (err) {
    console.error(`thread: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
