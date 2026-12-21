import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { QUIET_MS, findProblems, logLines, openIds, readState } from "../scripts/thread-check.ts";
import { nameProblem, startThread } from "../scripts/thread.ts";

const NOW = Date.parse("2026-12-20T12:00:00Z");
const OLD = NOW - QUIET_MS - 1;
const RECENT = NOW - 60_000;

const bases: string[] = [];
afterEach(() => {
  for (const base of bases.splice(0)) rmSync(base, { recursive: true, force: true });
});

/** A repository with dev checked out, one commit, and a node_modules folder. */
function repo(): { root: string; git: (...args: string[]) => string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "pi-desk-thread-")));
  bases.push(base);
  const root = join(base, "repo");
  mkdirSync(root);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q", "-b", "dev");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  writeFileSync(join(root, ".gitignore"), "node_modules\n.worktrees/\n");
  writeFileSync(join(root, "a.txt"), "a\n");
  git("add", ".");
  git("commit", "-qm", "start");
  mkdirSync(join(root, "node_modules", "ws"), { recursive: true });
  return { root, git };
}

describe("npm run thread <name>", () => {
  it("takes short kebab-case names only", () => {
    expect(nameProblem(undefined)).toMatch(/npm run thread <name>/);
    for (const bad of ["", "Fix", "fix sidebar", "fix/sidebar", "-x", "x-", "../x"]) expect(nameProblem(bad), bad).not.toBeNull();
    for (const good of ["fix-sidebar-width", "a1", "x"]) expect(nameProblem(good), good).toBeNull();
  });

  it("makes a worktree on thread/<name> from dev, with node_modules linked, from any folder of the repository", () => {
    const { root, git } = repo();
    git("switch", "-q", "-c", "elsewhere");
    git("commit", "-q", "--allow-empty", "-m", "not on dev");
    mkdirSync(join(root, "sub"));
    const folder = startThread("fix-x", join(root, "sub"));
    expect(folder).toBe(join(root, ".worktrees", "fix-x"));
    expect(git("-C", folder, "branch", "--show-current")).toBe("thread/fix-x");
    expect(git("rev-parse", "thread/fix-x")).toBe(git("rev-parse", "dev"));
    expect(existsSync(join(folder, "node_modules", "ws"))).toBe(true);
    expect(git("-C", folder, "status", "--porcelain")).toBe(""); // the link is ignored

    // From inside another worktree it still goes beside the main checkout.
    expect(startThread("fix-y", folder)).toBe(join(root, ".worktrees", "fix-y"));
    expect(() => startThread("fix-x", root)).toThrow(/already exists/);
  });
});

describe("the daily check for work that has not reached dev", () => {
  it("reports thread branches with commits dev lacks, once they have been still for a day", () => {
    const problems = findProblems(
      [
        { name: "thread/left", ahead: 3, lastCommitMs: OLD },
        { name: "thread/busy", ahead: 2, lastCommitMs: RECENT },
        { name: "thread/merged", ahead: 0, lastCommitMs: OLD },
        { name: "feature/other", ahead: 5, lastCommitMs: OLD },
      ],
      [],
      NOW,
    );
    expect(problems).toEqual([{ id: "pi-desk/unmerged/thread/left", title: "Merge thread/left into dev, or drop it", evidence: expect.stringMatching(/^3 commits not on dev, the last on 2026-12-19$/) }]);
  });

  it("reports checkouts with uncommitted changes left for a day, dev's own included", () => {
    const problems = findProblems(
      [],
      [
        { path: "/r", branch: "dev", changed: 2, newestChangeMs: OLD },
        { path: "/r/.worktrees/a", branch: "thread/a", changed: 1, newestChangeMs: OLD },
        { path: "/r/.worktrees/b", branch: "thread/b", changed: 4, newestChangeMs: RECENT },
        { path: "/r/.worktrees/c", branch: "thread/c", changed: 0, newestChangeMs: 0 },
        { path: "/r/.worktrees/gone files", branch: "", changed: 1, newestChangeMs: 0 },
      ],
      NOW,
    );
    expect(problems.map((problem) => problem.id)).toEqual(["pi-desk/dirty/dev", "pi-desk/dirty/thread/a", "pi-desk/dirty/gone-files"]);
    expect(problems[0]?.title).toMatch(/^Move the uncommitted changes on dev/);
    expect(problems[1]?.evidence).toBe("1 file changed on thread/a, the newest on 2026-12-19");
  });

  it("logs each problem once and closes it when it is gone, leaving other alerts in the log alone", () => {
    const at = new Date(2026, 11, 20, 10, 30, 0);
    const a = { id: "pi-desk/unmerged/thread/a", title: "Merge thread/a into dev, or drop it", evidence: "1 commit" };
    const b = { id: "pi-desk/dirty/dev", title: "Move", evidence: "2 files" };
    const first = logLines("", [a], at);
    expect(first).toEqual(["2026-12-20 10:30:00 ACTION insight pi-desk/unmerged/thread/a Merge thread/a into dev, or drop it | 1 commit"]);
    let log = `2026-12-01 09:00:00 ACTION insight someone/else keep me | x\n${first.join("\n")}\n`;
    expect(logLines(log, [a], at)).toEqual([]); // still open: not repeated
    const second = logLines(log, [b], at);
    expect(second).toEqual(["2026-12-20 10:30:00 ACTION insight pi-desk/dirty/dev Move | 2 files", "2026-12-20 10:30:00 RESOLVED pi-desk/unmerged/thread/a merged, committed or discarded"]);
    log += `${second.join("\n")}\n`;
    expect([...openIds(log)]).toEqual(["pi-desk/dirty/dev"]);
    expect(logLines(log, [a, b], at)).toHaveLength(1); // a came back: a new alert
  });

  it("reads branches and checkouts from a real repository", () => {
    const { root, git } = repo();
    const folder = startThread("left", root);
    writeFileSync(join(folder, "b.txt"), "b\n");
    git("-C", folder, "add", "b.txt");
    git("-C", folder, "commit", "-qm", "b");
    writeFileSync(join(folder, "c.txt"), "uncommitted\n");
    writeFileSync(join(root, "a.txt"), "edited on dev\n");
    utimesSync(join(root, "a.txt"), new Date(OLD), new Date(OLD));
    const { branches, checkouts } = readState(folder);
    expect(branches).toEqual([{ name: "thread/left", ahead: 1, lastCommitMs: expect.any(Number) }]);
    expect(checkouts.map(({ branch, changed }) => ({ branch, changed }))).toEqual([
      { branch: "dev", changed: 1 },
      { branch: "thread/left", changed: 1 },
    ]);
    expect(checkouts[0]?.newestChangeMs).toBe(OLD);
  });
});
