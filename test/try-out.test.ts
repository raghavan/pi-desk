/** The Try button: a checkout's own `try` script, run on a click and closed with Pi Desk. Real processes, no app window. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { packagesProblem, prepare } from "../scripts/try.ts";
import { staleSteps } from "../src/app/dev-refresh.ts";
import { TryOuts, hasTryScript, tryEnv } from "../src/server/try-out.ts";
import { parseClientMsg } from "../src/shared/protocol.ts";

let base: string;
let tries: TryOuts;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "pi-desk-try-test-")));
  tries = new TryOuts(1_500);
});
afterEach(async () => {
  await tries.stop();
  rmSync(base, { recursive: true, force: true });
});

function checkout(name: string, script?: string): string {
  const dir = join(base, name);
  mkdirSync(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name, scripts: script === undefined ? {} : { try: script } }));
  return dir;
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** A script that says which process it is and stays. */
const STAYS = `node -e "require('fs').appendFileSync('pids', process.pid + '\\n'); setInterval(() => {}, 1000)"`;
const pids = (dir: string) => readFileSync(join(dir, "pids"), "utf8").trim().split("\n").map(Number);

describe("the try script", () => {
  it("is there only when package.json names one", () => {
    expect(hasTryScript(checkout("with", "node x.js"))).toBe(true);
    expect(hasTryScript(checkout("without"))).toBe(false);
    expect(hasTryScript(join(base, "nowhere"))).toBe(false);
    const broken = checkout("broken");
    writeFileSync(join(broken, "package.json"), "{");
    expect(hasTryScript(broken)).toBe(false);
  });

  it("does not hand on what is about the Pi Desk you use", () => {
    expect(tryEnv({ PATH: "/bin", PI_DESK_STATE_DIR: "/mine", PI_DESK_KB_DIR: "/mine", ELECTRON_RUN_AS_NODE: "1" })).toEqual({ PATH: "/bin" });
  });

  it("runs in the checkout, starts afresh when pressed again, and ends with Pi Desk", async () => {
    const dir = checkout("app", STAYS);
    await tries.start(dir);
    await tries.start(dir);
    const [first, second] = pids(dir) as [number, number];
    expect(alive(first)).toBe(false);
    expect(alive(second)).toBe(true);
    await tries.stop();
    expect(alive(second)).toBe(false);
  }, 15_000);

  it("ends what the script left in the background, though npm has ended", async () => {
    const dir = checkout("behind", `${STAYS} >/dev/null 2>&1 &`);
    await tries.start(dir);
    await expect.poll(() => existsSync(join(dir, "pids")), { timeout: 5_000 }).toBe(true);
    const [pid] = pids(dir) as [number];
    expect(alive(pid)).toBe(true);
    await tries.stop();
    await expect.poll(() => alive(pid)).toBe(false);
  }, 15_000);

  it("leaves one running when it is pressed twice at once", async () => {
    const dir = checkout("twice", STAYS);
    await tries.start(dir);
    await Promise.all([tries.start(dir), tries.start(dir)]);
    await expect.poll(() => pids(dir).filter(alive).length).toBe(1);
    await tries.stop();
    await expect.poll(() => pids(dir).filter(alive).length).toBe(0);
  }, 20_000);

  it("says why it failed, and one that opens something and ends is fine", async () => {
    await expect(tries.start(checkout("bad", "echo starting && echo 'port 3000 is taken' >&2 && exit 3"))).rejects.toThrow("The try script failed: port 3000 is taken");
    await expect(tries.start(checkout("quick", "true"))).resolves.toBeUndefined();
  });

  it("is asked for by thread, never by folder", () => {
    expect(parseClientMsg('{"kind":"try_work","reqId":"c1","threadId":"t1","folder":"/etc"}')).toEqual({ kind: "try_work", reqId: "c1", threadId: "t1" });
    expect(parseClientMsg('{"kind":"try_work","reqId":"c1"}')).toBeNull();
  });
});

describe("trying Pi Desk itself", () => {
  it("keeps everything in one temporary folder, with a project of its own", () => {
    const { dir, project, env } = prepare("fix");
    try {
      expect(existsSync(join(project, ".git"))).toBe(true);
      expect(Object.keys(env).sort()).toEqual(["PI_CODING_AGENT_SESSION_DIR", "PI_DESK_KB_DIR", "PI_DESK_STATE_DIR"]);
      for (const path of [project, ...Object.values(env)]) expect(path.startsWith(`${dir}/`)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never installs into the main checkout's packages from a worktree", () => {
    const main = checkout("main");
    const tree = checkout("tree");
    for (const dir of [main, tree]) {
      writeFileSync(join(dir, "package-lock.json"), "{}");
      mkdirSync(join(dir, "dist", "client"), { recursive: true });
      writeFileSync(join(dir, "dist", "client", "index.html"), "");
    }
    expect(staleSteps(tree)).toEqual(["packages"]); // none there: it installs its own
    expect(packagesProblem(tree)).toContain("not installed");
    mkdirSync(join(main, "node_modules"));
    symlinkSync(join(main, "node_modules"), join(tree, "node_modules"));
    expect(staleSteps(tree)).toEqual([]);
    expect(packagesProblem(tree)).toBeNull();
    writeFileSync(join(tree, "package-lock.json"), '{"changed":1}');
    expect(staleSteps(tree)).toEqual([]);
    expect(packagesProblem(tree)).toContain("changes the packages");
  });
});
