/**
 * Shipping: the private `dev` branch reaches the public `main` only as one
 * snapshot commit per ship, with a message made here, and the git hooks keep
 * everything else off `main` and the private branches off the remote.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { commitProblem, isPrivate, pushProblems } from "../scripts/git-guard.ts";
import { NothingToShip, areaOf, nextSequence, parseNumstat, ship, shipMessage } from "../scripts/ship.ts";

const GUARD = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "git-guard.ts");
const REF_HOOK = join(dirname(fileURLToPath(import.meta.url)), "..", ".githooks", "reference-transaction");
const NOW = new Date(2026, 11, 15, 10, 0);

describe("the ship commit's message", () => {
  it("numbers the day's ships from those already on main", () => {
    expect(nextSequence([], "2026-12-15")).toBe(1);
    expect(nextSequence(["Update 2026-12-15 #1: src", "Update 2026-12-14 #7: src", "Fix a thing"], "2026-12-15")).toBe(2);
    expect(nextSequence(["Update 2026-12-15 #3: a", "Update 2026-12-15 #10: b"], "2026-12-15")).toBe(11);
  });

  it("names where the change is, coarsely", () => {
    expect(areaOf("src/client/view/App.tsx")).toBe("src/client");
    expect(areaOf("test/ship.test.ts")).toBe("test");
    expect(areaOf("README.md")).toBe("README.md");
  });

  it("is unique per ship and says what changed, not how the day went", () => {
    const changes = [
      { path: "src/server/a.ts", added: 10, deleted: 2 },
      { path: "src/server/b.ts", added: 1, deleted: 0 },
      { path: "README.md", added: 3, deleted: 3 },
    ];
    expect(shipMessage(changes, "2026-12-15", 2)).toBe(
      "Update 2026-12-15 #2: README.md, src/server\n\n3 files changed, +14 -5.\n\n- src/server/a.ts\n- src/server/b.ts\n- README.md\n",
    );
    const many = Array.from({ length: 7 }, (_, i) => ({ path: `d${i}/x/f`, added: 0, deleted: 0 }));
    expect(shipMessage(many, "2026-12-15", 1).split("\n")[0]).toBe("Update 2026-12-15 #1: d0/x, d1/x, d2/x, d3/x, d4/x and 2 more");
  });

  it("reads git's numstat, binary files included", () => {
    expect(parseNumstat("3\t1\ta b.ts\0-\t-\ticon.png\0")).toEqual([
      { path: "a b.ts", added: 3, deleted: 1 },
      { path: "icon.png", added: 0, deleted: 0 },
    ]);
  });
});

describe("the git guard", () => {
  const sha = (c: string) => c.repeat(40);

  it("refuses commits on main, unless shipping", () => {
    expect(commitProblem("main", {})).toMatch(/npm run ship/);
    expect(commitProblem("main", { PI_DESK_SHIP: "1" })).toBeNull();
    expect(commitProblem("main", {}, true)).toMatch(/npm run ship/); // a merge into main too
    expect(commitProblem("thread/x", {})).toBeNull();
    expect(commitProblem("", {})).toBeNull(); // detached, mid-rebase
  });

  it("lets dev get work only by merges, unless the owner says so", () => {
    expect(commitProblem("dev", {})).toMatch(/npm run thread/);
    expect(commitProblem("dev", {}, true)).toBeNull();
    expect(commitProblem("dev", { PI_DESK_DEV_COMMIT: "1" })).toBeNull();
    expect(commitProblem("dev", { PI_DESK_DEV_COMMIT: "0" })).toMatch(/merges only/);
  });

  it("keeps dev and thread branches off the remote, under any name", () => {
    expect(isPrivate("refs/heads/dev")).toBe(true);
    expect(isPrivate("refs/heads/thread/fix-x")).toBe(true);
    expect(isPrivate("refs/heads/develop")).toBe(false);
    expect(pushProblems([`refs/heads/dev ${sha("a")} refs/heads/backup ${sha("0")}`], {}, () => true)).toHaveLength(1);
    expect(pushProblems([`refs/heads/x ${sha("a")} refs/heads/thread/x ${sha("0")}`], { PI_DESK_SHIP: "1" }, () => true)).toHaveLength(1);
  });

  it("lets main be pushed only by ship, one commit on top", () => {
    const line = `${sha("a")} ${sha("a")} refs/heads/main ${sha("b")}`;
    expect(pushProblems([line], {}, () => true)).toHaveLength(1);
    expect(pushProblems([line], { PI_DESK_SHIP: "1" }, () => true)).toEqual([]);
    expect(pushProblems([line], { PI_DESK_SHIP: "1" }, () => false)).toHaveLength(1);
    expect(pushProblems([`${sha("a")} ${sha("a")} refs/heads/main ${sha("0")}`], { PI_DESK_SHIP: "1" }, () => true)).toHaveLength(1);
  });

  it("lets other branches, tags and deletions through", () => {
    expect(pushProblems([`refs/heads/feature ${sha("a")} refs/heads/feature ${sha("0")}`, `refs/tags/v1 ${sha("a")} refs/tags/v1 ${sha("0")}`, `(delete) ${sha("0")} refs/heads/dev ${sha("b")}`], {}, () => false)).toEqual([]);
  });
});

// Real git: clones, commits and pushes through hooks that start Node. Each takes seconds when the full suite runs alongside.
describe("npm run ship, against a real remote", { timeout: 30_000 }, () => {
  /** A bare "origin" with one commit on main, and a clone with dev checked out and the guard as its pre-push hook. */
  function setup(): { work: string; origin: string; git: (...args: string[]) => string } {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "pi-desk-ship-")));
    const origin = join(base, "origin.git");
    const work = join(base, "work");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    execFileSync("git", ["clone", "-q", origin, work], { stdio: "ignore" });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: work, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    git("checkout", "-q", "-b", "main");
    writeFileSync(join(work, "a.txt"), "one\n");
    git("add", "a.txt");
    git("commit", "-qm", "Start");
    git("push", "-q", "origin", "main");
    git("switch", "-q", "-c", "dev");
    const hooks = join(base, "hooks");
    mkdirSync(hooks);
    writeFileSync(join(hooks, "pre-push"), `#!/bin/sh\nexec node ${JSON.stringify(GUARD)} push\n`);
    chmodSync(join(hooks, "pre-push"), 0o755);
    copyFileSync(REF_HOOK, join(hooks, "reference-transaction"));
    chmodSync(join(hooks, "reference-transaction"), 0o755);
    git("config", "core.hooksPath", hooks);
    return { work, origin, git };
  }
  const commitFile = (git: (...args: string[]) => string, work: string, file: string, text: string, message: string) => {
    mkdirSync(dirname(join(work, file)), { recursive: true });
    writeFileSync(join(work, file), text);
    git("add", file);
    git("commit", "-qm", message);
  };
  const publicLog = (origin: string) => execFileSync("git", ["log", "--format=%s", "main"], { cwd: origin, encoding: "utf8" }).trim().split("\n");
  const noCheck = () => {};

  it("publishes the day's commits as one, hides them, and ships again without replaying", () => {
    const { work, origin, git } = setup();
    commitFile(git, work, "src/x/a.ts", "a\n", "WIP: secret detail one");
    commitFile(git, work, "src/x/a.ts", "b\n", "WIP: secret detail two");

    const first = ship({ cwd: work, now: NOW, check: noCheck, quiet: true });
    expect(first.message.split("\n")[0]).toBe("Update 2026-12-15 #1: src/x");
    expect(publicLog(origin)).toEqual(["Update 2026-12-15 #1: src/x", "Start"]);
    expect(git("rev-parse", "main")).toBe(first.sha);
    expect(git("rev-parse", "main^{tree}")).toBe(git("rev-parse", "dev^{tree}"));

    commitFile(git, work, "b.txt", "more\n", "WIP: three");
    const second = ship({ cwd: work, now: NOW, check: noCheck, quiet: true });
    expect(second.message).toContain("Update 2026-12-15 #2: b.txt");
    expect(second.message).toContain("1 file changed, +1 -0.");
    expect(publicLog(origin)).toEqual(["Update 2026-12-15 #2: b.txt", "Update 2026-12-15 #1: src/x", "Start"]);
    expect(execFileSync("git", ["log", "--format=%B", "main"], { cwd: origin, encoding: "utf8" })).not.toContain("secret");
  });

  it("stops, changing nothing, when there is nothing to ship or the checks fail", () => {
    const { work, origin, git } = setup();
    expect(() => ship({ cwd: work, now: NOW, check: noCheck, quiet: true })).toThrow(NothingToShip);
    commitFile(git, work, "c.txt", "c\n", "c");
    expect(() => ship({ cwd: work, now: NOW, check: () => { throw new Error("tests failed"); }, quiet: true })).toThrow(/tests failed/);
    expect(publicLog(origin)).toEqual(["Start"]);
  });

  it("ships dev as committed, tested in a checkout of its own, whatever the folder has checked out", () => {
    const { work, origin, git } = setup();
    commitFile(git, work, "c.txt", "committed\n", "c");
    git("switch", "-q", "-c", "thread/other");
    writeFileSync(join(work, "c.txt"), "half-done edit of another thread\n");
    let seen = "";
    let checkout = "";
    ship({ cwd: work, now: NOW, check: (dir) => { checkout = dir; seen = readFileSync(join(dir, "c.txt"), "utf8"); }, quiet: true });
    expect(seen).toBe("committed\n");
    expect(checkout).not.toBe(work);
    expect(existsSync(checkout)).toBe(false); // removed afterwards
    expect(git("worktree", "list", "--porcelain")).not.toContain(".worktrees/");
    expect(readFileSync(join(work, "c.txt"), "utf8")).toBe("half-done edit of another thread\n");
    expect(execFileSync("git", ["show", "main:c.txt"], { cwd: origin, encoding: "utf8" })).toBe("committed\n");
  });

  it("gives its checkout the repository's node_modules, and leaves them in place afterwards", () => {
    const { work, git } = setup();
    writeFileSync(join(work, ".gitignore"), "node_modules\n.worktrees/\n");
    git("add", ".gitignore");
    git("commit", "-qm", "ignore");
    mkdirSync(join(work, "node_modules", "ws"), { recursive: true });
    writeFileSync(join(work, "node_modules", "ws", "package.json"), "{}\n");
    let found = false;
    ship({ cwd: work, now: NOW, check: (dir) => { found = existsSync(join(dir, "node_modules", "ws", "package.json")); }, quiet: true });
    expect(found).toBe(true);
    expect(existsSync(join(work, "node_modules", "ws", "package.json"))).toBe(true);
  });

  it("refuses while main is checked out, and removes its checkout when the tests fail", () => {
    const { work, git } = setup();
    commitFile(git, work, "c.txt", "c\n", "c");
    git("worktree", "add", "-q", join(work, "..", "main-tree"), "main");
    expect(() => ship({ cwd: work, check: noCheck, quiet: true })).toThrow(/checked out in a worktree/);
    git("worktree", "remove", join(work, "..", "main-tree"));
    expect(() => ship({ cwd: work, check: () => { throw new Error("tests failed"); }, quiet: true })).toThrow(/tests failed/);
    expect(git("worktree", "list", "--porcelain")).not.toContain(".worktrees/");
  });

  it("asks for a merge when the public main has changes dev lacks", () => {
    const { work, origin, git } = setup();
    const other = join(work, "..", "other");
    execFileSync("git", ["clone", "-q", origin, other], { stdio: "ignore" });
    writeFileSync(join(other, "pr.txt"), "from a pull request\n");
    execFileSync("git", ["add", "pr.txt"], { cwd: other });
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-qm", "PR"], { cwd: other });
    execFileSync("git", ["push", "-q", "origin", "main"], { cwd: other, stdio: "ignore" });
    commitFile(git, work, "c.txt", "c\n", "c");
    expect(() => ship({ cwd: work, check: noCheck, quiet: true })).toThrow(/git merge origin\/main/);
    git("merge", "-q", "--no-edit", "origin/main");
    expect(ship({ cwd: work, now: NOW, check: noCheck, quiet: true }).message).toContain("c.txt");
  });

  it("the hook refuses a plain push of main or dev", () => {
    const { work, git } = setup();
    commitFile(git, work, "c.txt", "c\n", "c");
    const push = (...args: string[]) => spawnSync("git", ["push", "-q", ...args], { cwd: work, encoding: "utf8", env: { ...process.env, PI_DESK_SHIP: "" } });
    expect(push("origin", "dev").status).not.toBe(0);
    expect(push("origin", "dev:main").status).not.toBe(0);
    expect(push("origin", "dev:refs/heads/backup").status).not.toBe(0);
  });

  it("local main cannot be moved by any git command but ship: commit, reset, branch -f, fast-forward, cherry-pick", () => {
    const { work, git } = setup();
    commitFile(git, work, "c.txt", "c\n", "on dev");
    const tries = (...args: string[]) => spawnSync("git", args, { cwd: work, encoding: "utf8", env: { ...process.env, PI_DESK_SHIP: "", GITHUB_ACTIONS: "" } });
    const before = git("rev-parse", "main");
    expect(tries("branch", "-f", "main", "dev").status).not.toBe(0);
    expect(tries("update-ref", "refs/heads/main", "dev").status).not.toBe(0);
    git("switch", "-q", "main");
    expect(tries("merge", "--ff-only", "dev").status).not.toBe(0);
    expect(tries("cherry-pick", "dev").status).not.toBe(0);
    spawnSync("git", ["cherry-pick", "--abort"], { cwd: work });
    writeFileSync(join(work, "d.txt"), "d\n");
    git("add", "d.txt");
    expect(tries("commit", "--no-verify", "-qm", "straight to main").stderr).toMatch(/main moves only with npm run ship/);
    git("reset", "-q", "--hard");
    expect(git("rev-parse", "main")).toBe(before);
    git("switch", "-q", "dev");
    expect(tries("commit", "--allow-empty", "-qm", "dev is fine").status).toBe(0);
  });

  it("refuses a commit made on dev itself, and takes merges, resolved conflicts and the owner's own commits", () => {
    const { work, git } = setup();
    const hooks = git("config", "core.hooksPath");
    for (const [hook, mode] of [["pre-commit", "commit"], ["pre-merge-commit", "merge"]] as const) {
      writeFileSync(join(hooks, hook), `#!/bin/sh\nexec node ${JSON.stringify(GUARD)} ${mode}\n`);
      chmodSync(join(hooks, hook), 0o755);
    }
    const env = { ...process.env, PI_DESK_SHIP: "", PI_DESK_DEV_COMMIT: "" };
    const tries = (...args: string[]) => spawnSync("git", args, { cwd: work, encoding: "utf8", env });

    writeFileSync(join(work, "c.txt"), "straight on dev\n");
    git("add", "c.txt");
    const straight = tries("commit", "-qm", "straight on dev");
    expect(straight.status).not.toBe(0);
    expect(straight.stderr).toMatch(/npm run thread/);
    expect(spawnSync("git", ["commit", "-qm", "the owner's own"], { cwd: work, encoding: "utf8", env: { ...env, PI_DESK_DEV_COMMIT: "1" } }).status).toBe(0);

    // A thread's branch, merged with a merge commit.
    git("switch", "-q", "-c", "thread/a", "main");
    commitFile(git, work, "c.txt", "from a\n", "a");
    git("switch", "-q", "dev");
    expect(tries("merge", "-q", "--no-edit", "thread/a").status).not.toBe(0); // conflicts with the owner's commit
    writeFileSync(join(work, "c.txt"), "resolved\n");
    git("add", "c.txt");
    expect(tries("commit", "-q", "--no-edit").status).toBe(0); // concluding the merge

    git("switch", "-q", "-c", "thread/b", "main");
    commitFile(git, work, "b.txt", "b\n", "b");
    git("switch", "-q", "dev");
    expect(tries("merge", "-q", "--no-ff", "--no-edit", "thread/b").status).toBe(0);
    expect(git("log", "--format=%s", "-1")).toBe("Merge branch 'thread/b' into dev");
  });

  it("lets a GitHub Actions checkout move main, as the release runner's kept folder needs", () => {
    const { work, git } = setup();
    commitFile(git, work, "c.txt", "c\n", "on dev");
    const ci = spawnSync("git", ["checkout", "-q", "--force", "-B", "main", "dev"], { cwd: work, encoding: "utf8", env: { ...process.env, PI_DESK_SHIP: "", GITHUB_ACTIONS: "true" } });
    expect(ci.stderr).toBe("");
    expect(git("rev-parse", "main")).toBe(git("rev-parse", "dev"));
  });
});
