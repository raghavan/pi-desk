import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isSourceCheckout, relaunchArgs, runStep, staleSteps } from "../src/app/dev-refresh.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A checkout with each file at the given age in seconds (larger is older). */
function checkout(files: Record<string, number>): string {
  const root = mkdtempSync(join(tmpdir(), "pi-desk-refresh-"));
  roots.push(root);
  const now = Date.now() / 1000;
  for (const [path, age] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, "");
    utimesSync(full, now - age, now - age);
  }
  return root;
}

const UP_TO_DATE = {
  ".git/HEAD": 100,
  "node_modules/vite/bin/vite.js": 100,
  "package-lock.json": 100,
  "node_modules/.package-lock.json": 50,
  "src/client/main.tsx": 100,
  "src/shared/protocol.ts": 100,
  "vite.config.ts": 100,
  "dist/client/index.html": 50,
};

describe("bringing a source checkout up to date at start", () => {
  it("knows a source checkout from a downloaded app's copy", () => {
    expect(isSourceCheckout(checkout(UP_TO_DATE))).toBe(true);
    expect(isSourceCheckout(checkout({ "src/client/main.tsx": 1, "dist/client/index.html": 1 }))).toBe(false);
    expect(isSourceCheckout(checkout({ ".git/HEAD": 1 }))).toBe(false); // no Vite: nothing could build
  });

  it("does nothing when packages and page are newer than what they come from", () => {
    expect(staleSteps(checkout(UP_TO_DATE))).toEqual([]);
  });

  it("rebuilds the page after a merge changes the client, the shared code or the Vite config", () => {
    for (const changed of ["src/client/main.tsx", "src/shared/protocol.ts", "vite.config.ts", "src/client/new-file.ts"]) {
      expect(staleSteps(checkout({ ...UP_TO_DATE, [changed]: 10 })), changed).toEqual(["ui"]);
    }
  });

  it("builds the page when it was never built", () => {
    const { "dist/client/index.html": _built, ...rest } = UP_TO_DATE;
    expect(staleSteps(checkout(rest))).toEqual(["ui"]);
  });

  it("leaves the page alone when only the server changed: a restart loads it", () => {
    expect(staleSteps(checkout({ ...UP_TO_DATE, "src/server/main.ts": 1 }))).toEqual([]);
  });

  it("installs packages first when the lock file changed", () => {
    expect(staleSteps(checkout({ ...UP_TO_DATE, "package-lock.json": 10, "src/client/main.tsx": 10 }))).toEqual(["packages", "ui"]);
  });

  it("runs Vite's build in the checkout and reports what it printed", async () => {
    const root = checkout(UP_TO_DATE);
    writeFileSync(join(root, "node_modules/vite/bin/vite.js"), "console.log(process.argv.slice(2).join(' '), process.cwd()); process.exit(0);");
    const ok = await runStep("ui", root, process.execPath, false);
    expect(ok.ok).toBe(true);
    expect(ok.output).toContain("build --logLevel warn");

    writeFileSync(join(root, "node_modules/vite/bin/vite.js"), "console.error('syntax error in App.tsx'); process.exit(1);");
    const failed = await runStep("ui", root, process.execPath, false);
    expect(failed).toEqual({ ok: false, output: expect.stringContaining("syntax error in App.tsx") });
  });

  it("restarts with the same arguments, but back on the thread you were on", () => {
    expect(relaunchArgs(["--project", "/p", "--node", "/n", "--new"])).toEqual(["--project", "/p", "--node", "/n"]);
    expect(relaunchArgs(["--demo"])).toEqual(["--demo"]);
  });
});
