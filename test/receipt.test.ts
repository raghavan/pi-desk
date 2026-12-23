/** How far a thread's work got: read from Pi's tool calls and from real git repositories. No model. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Connection } from "../src/client/net/connection.ts";
import { receiptLine } from "../src/client/view-model/receipt.ts";
import { ReceiptLine } from "../src/client/view/ReceiptLine.tsx";
import { commitOf, receiptOf, workOf } from "../src/server/receipt.ts";
import { PIPEFAIL_DETAIL, checkName, checkOutcome, isCheckCommand } from "../src/shared/checks.ts";
import type { ThreadInfo } from "../src/shared/hub.ts";
import type { Receipt } from "../src/shared/receipt.ts";
import { parseQuery } from "../src/shared/queries.ts";
import { apply, asMessages, ready, toolCallMessage, toolResultMessage } from "./helpers/events.ts";

describe("what a check's exit code says", () => {
  it("names the check", () => {
    expect(checkName("cd /x && npm run typecheck && npm  test 2>&1 | tail -40")).toBe("npm test");
    expect(checkName("ls")).toBeUndefined();
    // What a command says is not what it runs.
    for (const said of ['git commit -qm "Fix it; npm test passes"', "gh pr create --body 'ran npm test'", 'echo "npm test: ok" >> log', "cat > notes.md <<'EOF'\nnpm test passed\nEOF\ngit status"]) expect(isCheckCommand(said), said).toBe(false);
    expect(checkName("npm run lint && git commit -m 'npm test'")).toBe("npm run lint");
    expect(isCheckCommand('sh -c "npm test"')).toBe(true);
    expect(checkName("npm test && git push origin make-it")).toBe("npm test");
  });

  it("is not fooled by a tool's name in a command that does something else", () => {
    for (const other of [
      "grep -n vitest package.json", "cat vitest.config.ts", "rg eslint src", "npm install --save-dev vitest", "which tsc", "git add test/playwright.config.ts", "git checkout -b make-faster",
      "pkill -f vitest", 'rg "npm test" README.md', "rg 'a|npm test' README.md", "./scripts/make.sh lint", "sed -n 1,9p scripts/make-mac-app.ts", "ls node_modules/.bin/tsc", "tsc --version", "npx playwright install",
      "ls # npm test", "cat <<EOF\nEOF\nls", 'sh -c "git commit -m \'x; npm test\'"',
    ]) expect(isCheckCommand(other), other).toBe(false);
  });

  it("finds a check wherever a command can start", () => {
    for (const check of [
      "CI=1 npm test", "FOO='a b' npm test", "cd 'my app' && npm test", "(cd app; npm test)", "timeout 60 npm test", "time npx --yes vitest run", "pnpm exec vitest", "./node_modules/.bin/vitest run", ".venv/bin/pytest -q",
      "python3 -m pytest", "/usr/bin/python3 -I -m unittest discover -s tests", "python3 -W error::ResourceWarning -m unittest x", "git ls-files '*.sh' | xargs -n 1 shellcheck", "find . -name '*.sh' -exec shellcheck {} \\;",
      "for f in *.sh; do bash -n $f; done", "if npm test; then echo ok; fi", "./gradlew test", "PI_DESK_LOGINS=1 sh -c 'cd ~/pi-desk && npm test'", "# it's slow\nnpm test\n# isn't it", "python3 - <<'EOF'\nx = 1\nEOF\nnpm test", "OUT=$(npm test)", 'echo "$X"; npm test',
    ]) expect(isCheckCommand(check), check).toBe(true);
  });

  it("reads long and odd commands quickly", () => {
    const start = performance.now();
    for (const odd of [`cat <<EOF\n${"\n".repeat(40_000)}`, `cat <<${"E".repeat(40_000)}`, `node ${"test".repeat(10_000)}`, "\n".repeat(40_000), "' ".repeat(20_001), `x=${"a".repeat(40_000)}`, "a/".repeat(20_000), "; time ".repeat(8_000), "python3 -I ".repeat(4_000)]) isCheckCommand(odd);
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it.each([
    ["npm test", "well", false, "passed"],
    ["npm test 2>&1", "well", false, "passed"],
    ["npm run typecheck && npm test", "well", false, "passed"],
    ["npm test && git commit -m x", "well", false, "passed"],
    ["npm test && git commit -m 'a; b || c'", "well", false, "passed"],
    ["npm test 2>&1 | tail -40", "well", false, "unknown"],
    ["npm test 2>&1 | tail -40", "well", true, "passed"],
    ["sh -c 'npm test | tail'", "well", true, "unknown"],
    ["npm test; echo done", "well", true, "unknown"],
    ["npm test || true", "well", true, "unknown"],
    ["npm test &", "well", true, "unknown"],
    ["npm test", "badly", false, "failed"],
    ["npm test 2>&1 | tail -40", "badly", true, "failed"],
    ["npm test | grep FAIL", "badly", true, "unknown"],
    ["npm test | head -5", "badly", true, "unknown"],
    ["npm test && git push", "badly", true, "unknown"],
    ["test -d dist || npm run build", "well", true, "unknown"],
    ["! npm test", "well", true, "unknown"],
    ["export X=$(npm test)", "well", true, "unknown"],
    ["export X=`npm test`", "well", true, "unknown"],
    ["cd $(git rev-parse --show-toplevel) && npm test", "well", true, "passed"],
    ["npm test 2>&1 | sed 's/a;b//'", "well", true, "passed"],
  ] as const)("%s, ended %s, pipefail %s: %s", (command, ended, pipefail, outcome) => {
    expect(checkOutcome(command, ended, pipefail)).toBe(outcome);
  });
});

let base: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "pi-desk-receipt-")));
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=Test", "-c", "user.email=test", "-c", "commit.gpgsign=false", ...args], { stdio: "pipe", encoding: "utf8" }).trim();
const put = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
};
function repo(name = "app"): string {
  const dir = join(base, name);
  put(join(dir, "a.ts"), "1\n");
  git(dir, "init", "-q", "-b", "dev");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "first");
  return dir;
}
const commit = (dir: string) => {
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "work");
};

type Call = [name: string, args: Record<string, unknown>, result?: Record<string, unknown> & { text?: string }];
/** A thread that made these tool calls, as loaded from its session file. */
const thread = (...calls: Call[]) => threadAt(2500, ...calls);
/** The same, at a time (milliseconds). */
function threadAt(timestamp: number, ...calls: Call[]) {
  const messages = calls.flatMap(([name, args, { text = "", ...extra } = {}], index) => [toolCallMessage(`c${index}`, name, args, { timestamp }), toolResultMessage(`c${index}`, name, text, extra)]);
  return apply(ready(), { type: "history_loaded", messages: asMessages(messages), isStreaming: false });
}
const edit = (path: string, extra = {}): Call => ["edit", { path }, extra];
const bash = (command: string, extra = {}): Call => ["bash", { command }, extra];
const failed = { isError: true, text: "1 failed\n\nCommand exited with code 1" };

describe("the work in a thread's tool calls", () => {
  const work = (...calls: Call[]) => workOf(thread(...calls), "/work", "/home/me");

  it("is the files Pi changed, by full path, each once; a refused or failed edit is none", () => {
    expect([...work(edit("a.ts"), edit("/work/a.ts"), edit("~/b.ts"), edit("c.ts", { isError: true }), edit("@d.ts"), edit("file:///work/e.ts"))!.files.keys()]).toEqual(["/work/a.ts", "/home/me/b.ts", "/work/d.ts", "/work/e.ts"]);
    expect(work(["read", { path: "a.ts" }], bash("npm test"))).toBeNull();
  });

  it("counts only a check that ran after the last edit of code", () => {
    expect(work(bash("npm test"), edit("a.ts"))?.check).toEqual({ outcome: "none" });
    expect(work(edit("a.ts"), bash("npm test"))?.check).toEqual({ outcome: "passed", name: "npm test", command: "npm test" });
    expect(work(edit("a.ts"), bash("npm test"), edit("README.md"))?.check).toMatchObject({ outcome: "passed" });
    expect(work(edit("a.ts"), bash("npm test"), edit("a.ts"))?.check).toEqual({ outcome: "none" });
    expect(work(edit("README.md"))?.check).toBeNull();
  });

  it("does not take a piped check's word for it unless the shell ran with pipefail", () => {
    const piped = "npm test 2>&1 | tail -40";
    expect(work(edit("a.ts"), bash(piped))?.check).toMatchObject({ outcome: "unknown" });
    expect(work(edit("a.ts"), bash(piped, { details: { [PIPEFAIL_DETAIL]: true } }))?.check).toMatchObject({ outcome: "passed" });
    expect(work(edit("a.ts"), bash(piped, { ...failed, details: { [PIPEFAIL_DETAIL]: true } }))?.check).toMatchObject({ outcome: "failed" });
  });

  it("keeps a failed test in front when Pi then looks for the tool's name", () => {
    expect(work(edit("a.ts"), bash("npm test", failed), bash("grep -n vitest package.json"))?.check).toMatchObject({ outcome: "failed", name: "npm test" });
  });

  it("does not let a commit message about tests stand in for a failed test", () => {
    expect(work(edit("a.ts"), bash("npm test", failed), bash('git commit -am "Fix; npm test next"'))?.check).toMatchObject({ outcome: "failed" });
  });

  it("does not call a check that was cut short a failure", () => {
    expect(work(edit("a.ts"), bash("npm test", failed))?.check).toMatchObject({ outcome: "failed" });
    expect(work(edit("a.ts"), bash("npm test", { isError: true, text: "Command aborted" }))?.check).toMatchObject({ outcome: "unknown" });
  });
});

describe("how far it got, asked of git", () => {
  const options = (cwd: string, more = {}) => ({ cwd, home: base, leaveOut: [join(base, "kb")], ...more });

  it("follows work in a worktree from uncommitted to merged to running, though the thread's folder is the main checkout", async () => {
    const app = repo();
    const tree = join(app, ".worktrees", "fix");
    git(app, "worktree", "add", "-q", "-b", "thread/fix", tree);
    const started = (await commitOf(app))!;
    const file = put(join(tree, "a.ts"), "2\n");
    const state = thread(edit(file), bash("npm test"));
    const own = { folder: app, commit: started };
    const now = (commit = started) => receiptOf(state, options(app, { own: { ...own, commit } }));
    expect(await now()).toMatchObject({ files: [{ name: "a.ts" }], branch: "thread/fix", merge: { into: "dev", state: "uncommitted" }, running: null });
    commit(tree);
    expect(await now()).toMatchObject({ merge: { into: "dev", state: "unmerged", commits: 1 }, running: null });
    git(app, "merge", "-q", "--no-ff", "-m", "Merge", "thread/fix");
    expect(await now()).toMatchObject({ merge: { into: "dev", state: "merged" }, running: false });
    expect(await now(await commitOf(app))).toMatchObject({ running: true });
    // Later work of others does not make this work "not running".
    const restarted = (await commitOf(app))!;
    put(join(app, "b.ts"), "1\n");
    commit(app);
    expect(await now(restarted)).toMatchObject({ running: true });
    // Another project: Pi Desk does not know what runs there.
    expect(await receiptOf(state, options(app))).toMatchObject({ merge: { state: "merged" }, running: null });
    // The checkout is gone: what became of the work is not guessed.
    git(app, "worktree", "remove", "--force", tree);
    expect(await now()).toMatchObject({ check: { outcome: "passed" }, merge: null, running: null });
  });

  it("can be tried from its checkout once it is checked, until it is merged, where the project says how", async () => {
    const app = repo();
    const tree = join(app, ".worktrees", "fix");
    git(app, "worktree", "add", "-q", "-b", "thread/fix", tree);
    const file = put(join(tree, "a.ts"), "2\n");
    const where = async (...calls: Call[]) => (await receiptOf(thread(edit(file), ...calls), options(app)))?.tryIn;
    expect(await where(bash("npm test"))).toBeUndefined(); // no try script
    put(join(tree, "package.json"), '{"scripts":{"try":"node try.js"}}');
    expect(await where(bash("npm test"))).toBe(tree);
    expect(await where()).toBeUndefined();
    expect(await where(bash("npm test", failed))).toBeUndefined();
    commit(tree);
    expect(await where(bash("npm test"))).toBe(tree);
    git(app, "merge", "-q", "--no-ff", "-m", "Merge", "thread/fix");
    expect(await where(bash("npm test"))).toBeUndefined();
  });

  it("does not hold other people's changes in the same checkout against it", async () => {
    const app = repo();
    const file = put(join(app, "c.ts"), "1\n");
    commit(app);
    put(join(app, "a.ts"), "someone else's\n");
    expect(await receiptOf(thread(edit(file)), options(app))).toMatchObject({ branch: "dev", merge: { state: "merged" } });
  });

  it("does not call work merged that is not in the branch, though the checkout is clean", async () => {
    const app = repo();
    const later = Date.now() + 60_000; // the first commit was made before it
    const where = async (path: string, at = later) => (await receiptOf(threadAt(at, edit(path), bash("npm test")), options(app)))!.merge;
    const file = join(app, "a.ts");
    const dated = (date: number, ...args: string[]) => execFileSync("git", ["-C", app, "-c", "user.name=Test", "-c", "user.email=test", "-c", "commit.gpgsign=false", ...args], { stdio: "pipe", env: { ...process.env, GIT_COMMITTER_DATE: `@${Math.floor(date / 1000)} +0000` } });
    // Committed on another branch, and the folder is back on dev.
    git(app, "checkout", "-q", "-b", "feature");
    put(file, "2\n");
    dated(later, "commit", "-qam", "work");
    git(app, "checkout", "-q", "dev");
    expect(await where(file)).toBeNull();
    dated(later, "merge", "-q", "--no-ff", "-m", "Merge", "feature");
    expect(await where(file)).toEqual({ into: "dev", state: "merged" });
    // Changed again and stashed, or thrown away.
    put(file, "3\n");
    git(app, "stash", "-q");
    expect(await where(file, later + 60_000)).toBeNull();
    // Never in git: ignored, or gone again.
    put(join(app, ".gitignore"), "out\n");
    commit(app);
    expect(await where(put(join(app, "out", "x.js"), "1"))).toBeNull();
    expect(await where(join(app, "gone.ts"))).toBeNull();
    // One of several is enough. A file taken out of git after Pi changed it did arrive.
    expect((await receiptOf(threadAt(later, edit(file), edit(join(app, "gone.ts"))), options(app)))!.merge).toBeNull();
    git(app, "rm", "-q", "a.ts");
    dated(later, "commit", "-qm", "remove");
    expect(await where(file)).toEqual({ into: "dev", state: "merged" });
  });

  it("counts the change made while merging, and says how many files it does not list", async () => {
    const app = repo();
    git(app, "checkout", "-q", "-b", "feature");
    put(join(app, "a.ts"), "2\n");
    commit(app);
    git(app, "checkout", "-q", "dev");
    put(join(app, "a.ts"), "3\n");
    commit(app);
    expect(() => git(app, "merge", "-q", "feature")).toThrow();
    const at = Date.now();
    put(join(app, "a.ts"), "23\n");
    commit(app);
    expect((await receiptOf(threadAt(at, edit(join(app, "a.ts"))), options(app)))!.merge).toMatchObject({ state: "merged" });
    const many = await receiptOf(thread(...Array.from({ length: 203 }, (_, n) => edit(join(app, `n${n}.ts`)))), options(app));
    expect(many).toMatchObject({ more: 3, merge: null });
    expect(receiptLine(many!).now).toBe("203 files changed.");
  });

  it("is as far as the part that is furthest behind", async () => {
    const [one, two] = [repo("one"), repo("two")];
    put(join(two, "a.ts"), "2\n");
    expect(await receiptOf(thread(edit(join(one, "a.ts")), edit(join(two, "a.ts"))), options(one))).toMatchObject({ files: [{}, {}], merge: { state: "uncommitted" } });
    // One part is in no repository: "merged" would be a guess.
    const loose = put(join(base, "loose", "x.ts"), "1\n");
    expect(await receiptOf(thread(edit(join(one, "a.ts")), edit(loose)), options(one))).toMatchObject({ merge: null, running: null });
  });

  it("has nothing to say about notes in the knowledge base or in a folder without git", async () => {
    const app = repo();
    expect(await receiptOf(thread(edit(put(join(base, "kb", "x.ts"), "1"))), options(app))).toBeNull();
    expect(await receiptOf(thread(edit(put(join(base, "notes", "x.md"), "1"))), options(app))).toBeNull();
    expect(await receiptOf(thread(bash("npm test")), options(app))).toBeNull();
  });

  it("the page can ask for it", () => {
    expect(parseQuery({ type: "receipt" })).toEqual({ type: "receipt" });
  });
});

describe("the receipt line", () => {
  afterEach(() => vi.useRealTimers());
  const receipt = (change: Partial<Receipt> = {}): Receipt => ({
    files: [{ path: "/w/a.ts", name: "a.ts" }],
    branch: "thread/fix",
    check: { outcome: "passed", name: "npm test", command: "npm test | tail -5" },
    merge: { into: "dev", state: "merged" },
    running: false,
    ...change,
  });
  const says = (change: Partial<Receipt>) => {
    const line = receiptLine(receipt(change));
    return [line.steps.join(" "), `${line.now} ${line.left}`.trim()];
  };

  it("shows each step it knows and names the one thing left", () => {
    const unmerged = { merge: { into: "dev", state: "unmerged", commits: 2 }, running: null } as const;
    expect(says({ ...unmerged, check: { outcome: "none" } })).toEqual(["done next later", "1 file changed. No check since the last edit"]);
    expect(says({ ...unmerged, check: { outcome: "failed", name: "npm test", command: "" } })).toEqual(["done bad later", "npm test failed"]);
    expect(says({ ...unmerged, check: { outcome: "unknown", name: "npm test", command: "" } })).toEqual(["done next later", "npm test ran. Its result was not recorded"]);
    expect(says(unmerged)).toEqual(["done done next", "npm test passed. Not in dev yet"]);
    expect(says({ merge: { into: "dev", state: "uncommitted" }, running: null })).toEqual(["done done next", "npm test passed. Not committed yet"]);
    expect(says({})).toEqual(["done done done next", "In dev. Restart to run it"]);
    expect(says({ running: true })).toEqual(["done done done done", "In dev and running"]);
    expect(says({ running: null })).toEqual(["done done done", "npm test passed. In dev."]);
    expect(says({ merge: null, running: null })).toEqual(["done done", "npm test passed."]);
  });

  it("keeps a failed check in front after a merge", () => {
    expect(says({ check: { outcome: "failed", name: "npm test", command: "" } })).toEqual(["done bad done later", "In dev. npm test failed"]);
  });

  it("opens to its sources, and has Reviewed only while the thread waits for review", () => {
    const finishedAt = "2026-12-13T21:25:00.000Z";
    vi.useFakeTimers({ now: Date.parse(finishedAt) + 4 * 60_000 });
    const draw = (review: boolean, startOpen: boolean) =>
      renderToStaticMarkup(createElement(ReceiptLine, { thread: { id: "t1", ...(review ? { review: { finishedAt, queuedAt: finishedAt } } : {}) } as unknown as ThreadInfo, connection: { call: vi.fn() } as unknown as Connection, answer: { receipt: receipt(), finishedAt }, startOpen }));
    expect(draw(false, false)).toContain("4 min ago");
    expect(draw(false, false)).not.toMatch(/Reviewed|<dl/);
    expect(draw(true, true)).not.toContain(">Try</button>");
    const tryIt = renderToStaticMarkup(createElement(ReceiptLine, { thread: { id: "t1" } as unknown as ThreadInfo, connection: { call: vi.fn() } as unknown as Connection, answer: { receipt: receipt({ tryIn: "/w" }), finishedAt } }));
    expect(tryIt).toContain(">Try</button>");
    const open = draw(true, true);
    expect(open).toContain(">Reviewed</button>");
    for (const text of [">a.ts</button>", "on thread/fix", "npm test | tail -5", "in dev", "before the merge"]) expect(open).toContain(text);
  });
});
