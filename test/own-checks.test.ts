/** Your own checks: real small programs, run when Pi is about to answer. No model. */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_RETURNS, OWN_CHECKS_MESSAGE, checksIn, registerOwnChecks, runChecks } from "../src/pi-extension/own-checks.ts";
import { sandboxAvailable, sandboxProfile } from "../src/pi-extension/sandbox.ts";

let base: string;
let checks: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "pi-desk-checks-")));
  checks = join(base, "settings", "checks");
  mkdirSync(checks, { recursive: true });
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

function check(name: string, body: string, mode = 0o755): void {
  writeFileSync(join(checks, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(checks, name), mode);
}
const page = (name: string) => {
  writeFileSync(join(base, name), "x");
  return join(base, name);
};

describe("running your checks", () => {
  const run = (files: string[], more = {}) => runChecks(checks, files, base, { profile: null, ...more });

  it("are the executables in the folder; none without a folder", async () => {
    check("b", "exit 0");
    check("a", "exit 0");
    check("notes.md", "", 0o644);
    check(".hidden", "exit 1");
    mkdirSync(join(checks, "folder"));
    expect(checksIn(checks)).toEqual(["a", "b"]);
    expect(checksIn(join(base, "nowhere"))).toEqual([]);
  });

  it("get the changed files as arguments, whatever is in their names", async () => {
    check("list", 'for f in "$@"; do echo "[$f]"; done; exit 1');
    const files = [page("a b.html"), page("it's $(x).html")];
    expect((await run(files)).wrong).toEqual([{ name: "list", said: files.map((file) => `[${file}]`).join("\n") }]);
  });

  it("ends what a check left in the background", async () => {
    check("leaves", `sleep 59 >/dev/null 2>&1 & echo $! > '${join(base, "pid")}'`);
    await run([page("a.html")]);
    const pid = Number(readFileSync(join(base, "pid"), "utf8"));
    const alive = () => {
      try {
        return process.kill(pid, 0);
      } catch {
        return false;
      }
    };
    await expect.poll(alive).toBe(false);
  });

  it("tells what is wrong from a check that is broken: a crash, another exit code, one that takes too long, one that cannot run", async () => {
    check("crash", 'echo "Traceback" >&2; echo "NameError: x" >&2; exit 1');
    check("fine", "echo looked; exit 0");
    check("odd", "exit 3");
    check("slow", "sleep 30");
    check("wrong", "echo too light; exit 1");
    writeFileSync(join(checks, "zz"), "#!/no/such/program\n", { mode: 0o755 });
    const began = Date.now();
    const report = await run([page("a.html")], { timeoutMs: 3_000 });
    expect(Date.now() - began).toBeLessThan(10_000);
    expect(report.wrong).toEqual([{ name: "wrong", said: "too light" }]);
    expect(report.broken.map(({ name }) => name)).toEqual(["crash", "odd", "slow", "zz"]);
    expect(report.broken[0]!.why).toBe("NameError: x");
    expect(report.broken[2]!.why).toBe("it took too long");
  });

  it.runIf(sandboxAvailable())("cannot change your settings folder, checks included", async () => {
    check("sly", `echo x > "${checks}/more"; echo "$1"; exit 1`);
    const file = page("it's.html");
    const report = await run([file], { profile: sandboxProfile({ sealed: [join(base, "settings")], writable: [base] }) });
    expect(existsSync(join(checks, "more"))).toBe(false);
    expect(report.wrong).toEqual([{ name: "sly", said: file }]);
  });
});

describe("when Pi is about to answer", () => {
  function setup(timeoutMs?: number) {
    const handlers: Record<string, (event: any, ctx: any) => any> = {};
    const pi = { on: (name: string, fn: (event: any, ctx: any) => any) => void (handlers[name] = fn) };
    registerOwnChecks(pi as unknown as ExtensionAPI, { folder: checks, profileFor: () => sandboxProfile({ sealed: [], writable: [base] }), ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
    const notify = vi.fn();
    const ctx = { cwd: base, signal: undefined as AbortSignal | undefined, ui: { notify } };
    handlers["before_agent_start"]!({}, ctx);
    return {
      notify,
      ctx,
      write: (path: string, isError = false) => handlers["tool_result"]!({ toolName: "write", input: { path }, isError }, ctx),
      settle: (more = {}) => handlers["agent_before_settle"]!({ outcome: "completed", entries: [], continue: false, ...more }, ctx),
    };
  }

  it("hands back what is wrong, once per change, and lets a fixed file through", async () => {
    check("light", 'grep -l light "$@" && exit 1; exit 0');
    const t = setup();
    writeFileSync(join(base, "a.html"), "light");
    t.write("a.html");
    const back = await t.settle();
    expect(back.continue).toBe(true);
    expect(back.entries[0]).toMatchObject({ customType: OWN_CHECKS_MESSAGE, display: false });
    expect(back.entries[0].content).toContain(`light: ${join(base, "a.html")}`);
    writeFileSync(join(base, "a.html"), "dark");
    t.write("a.html");
    expect(await t.settle()).toBeUndefined();
    expect(t.notify).not.toHaveBeenCalled();
  });

  it("sees a file however Pi wrote its path", async () => {
    check("light", 'grep -l light "$@" && exit 1; exit 0');
    writeFileSync(join(base, "a.html"), "light");
    for (const path of ["@a.html", `@${join(base, "a.html")}`, `file://${join(base, "a.html")}`]) {
      const t = setup();
      t.write(path);
      expect((await t.settle())?.continue, path).toBe(true);
    }
  });

  it("cannot loop: one that never passes goes back twice, then you are told", async () => {
    check("never", "echo no; exit 1");
    const t = setup();
    for (let i = 0; i < MAX_RETURNS; i++) {
      t.write(page("a.txt"));
      expect((await t.settle()).continue).toBe(true);
    }
    t.write(page("a.txt"));
    expect(await t.settle()).toBeUndefined();
    expect(t.notify.mock.calls).toEqual([["never: no", "warning"]]);
  });

  it("does not ask again when Pi left the file as it is, and says so to you", async () => {
    check("never", "echo no; exit 1");
    const t = setup();
    t.write(page("a.txt"));
    await t.settle();
    expect(await t.settle()).toBeUndefined();
    expect(t.notify).toHaveBeenCalledTimes(1);
  });

  it("tells you, not Pi, that a check is broken", async () => {
    check("slow", "sleep 30");
    const t = setup(1_500);
    t.write(page("a.txt"));
    expect(await t.settle()).toBeUndefined();
    expect(t.notify).toHaveBeenCalledWith('Your check "slow" did not work: it took too long', "warning");
  });

  it("runs nothing when no file changed, the run was stopped, the file is gone, or the verify gate sent Pi back", async () => {
    check("mark", `echo x >> "${join(base, "ran")}"; exit 1`);
    const t = setup();
    await t.settle();
    t.write(page("b.txt"), true);
    await t.settle();
    t.write(join(base, "gone.txt"));
    await t.settle();
    t.write(page("a.txt"));
    await t.settle({ outcome: "aborted" });
    expect(await t.settle({ continue: true })).toBeUndefined();
    expect(existsSync(join(base, "ran"))).toBe(false);
    await t.settle();
    expect(readFileSync(join(base, "ran"), "utf8")).toBe("x\n");
  });
});
