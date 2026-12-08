/**
 * What the Mac app remembers between launches (the open project, the window's
 * place) and the PATH it takes from your shell when opened from the Dock.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadAppState, saveAppState, usablePlace } from "../src/app/app-state.ts";
import { loginShellPath, mergePaths } from "../src/app/shell-path.ts";
import { shellQuote, signInScript } from "../src/app/sign-in.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pi-desk-app-state-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("the app's remembered state", () => {
  it("keeps the open project and the window place across a save and a load", () => {
    const file = join(dir, "app-state.json");
    saveAppState(file, { project: "/Users/me/code/app", window: { x: 10, y: 20, width: 1200, height: 800, maximized: true } });
    expect(loadAppState(file)).toEqual({ project: "/Users/me/code/app", window: { x: 10, y: 20, width: 1200, height: 800, maximized: true } });
    saveAppState(file, { project: null });
    expect(loadAppState(file)).toEqual({ project: null }); // a conversation without a folder
  });

  it("treats a missing or damaged file as nothing remembered, and drops a damaged part on its own", () => {
    expect(loadAppState(join(dir, "none.json"))).toEqual({});
    const file = join(dir, "bad.json");
    writeFileSync(file, "{ not json");
    expect(loadAppState(file)).toEqual({});
    writeFileSync(file, JSON.stringify({ project: "relative/path", window: { x: 1, y: 2, width: "wide", height: 3 } }));
    expect(loadAppState(file)).toEqual({});
    writeFileSync(file, JSON.stringify({ project: "/ok", window: { x: 1 } }));
    expect(loadAppState(file)).toEqual({ project: "/ok" });
  });

  it("uses a saved window place only while it is on a screen and big enough", () => {
    const screens = [{ x: 0, y: 0, width: 1440, height: 900 }];
    const minimum = { width: 640, height: 480 };
    const place = { x: 100, y: 50, width: 1000, height: 700 };
    expect(usablePlace(place, screens, minimum)).toEqual(place);
    expect(usablePlace(undefined, screens, minimum)).toBeNull();
    expect(usablePlace({ ...place, width: 300 }, screens, minimum)).toBeNull();
    // It was on a second screen that is not there now.
    expect(usablePlace({ ...place, x: 2000 }, screens, minimum)).toBeNull();
    expect(usablePlace({ ...place, x: 2000 }, [...screens, { x: 1440, y: 0, width: 1920, height: 1080 }], minimum)).toEqual({ ...place, x: 2000 });
  });
});

describe("the PATH from the login shell", () => {
  it("reads the PATH between its markers, ignoring what the shell's start-up files print", () => {
    let asked: string[] = [];
    const path = loginShellPath("/bin/zsh", (shell, args) => {
      asked = [shell, ...args];
      return { status: 0, stdout: "Welcome back!\n__PI_DESK_PATH__/opt/homebrew/bin:/usr/bin__PI_DESK_PATH__" };
    });
    expect(path).toBe("/opt/homebrew/bin:/usr/bin");
    expect(asked.slice(0, 4)).toEqual(["/bin/zsh", "-i", "-l", "-c"]);
  });

  it("gives null when the shell said nothing usable (it failed, or was cut off)", () => {
    expect(loginShellPath("/bin/zsh", () => ({ status: null, stdout: "" }))).toBeNull();
    expect(loginShellPath("/bin/zsh", () => ({ status: 0, stdout: "__PI_DESK_PATH____PI_DESK_PATH__" }))).toBeNull();
  });

  it("puts the shell's entries first and keeps the app's others, without duplicates", () => {
    expect(mergePaths("/opt/homebrew/bin:/usr/bin:/bin", "/usr/bin:/bin:/usr/sbin:/sbin")).toBe("/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin");
    expect(mergePaths("/a::/b", undefined)).toBe("/a:/b");
  });

  it("works with the real login shell on this machine", () => {
    const path = loginShellPath();
    expect(path).not.toBeNull();
    expect(path).toContain("/usr/bin");
  });
});

describe("Help → Sign In to a Model Provider", () => {
  /** Run the script with a stand-in for Pi that prints what it was asked, and `input` typed at the prompt. */
  const runScript = (input: string): string => {
    const fakePi = join(dir, "fake pi's cli.js"); // a space and a quote, as in "Pi Desk.app"
    writeFileSync(fakePi, "console.log('pi ' + process.argv.slice(2).join(' '));\n");
    const script = join(dir, "sign-in.command");
    writeFileSync(script, signInScript(process.execPath, fakePi, false), { mode: 0o700 });
    try {
      return execFileSync("/bin/sh", [script], { input, encoding: "utf8", env: { ...process.env, TERM: "dumb" } });
    } catch (err) {
      return String((err as { stdout?: string }).stdout ?? "");
    }
  };

  it("signs in with the provider typed, or the default, using the Pi it was given", () => {
    expect(runScript("anthropic\n")).toContain("pi auth login anthropic\npi auth check --provider anthropic");
    expect(runScript("\n")).toContain("pi auth login openai-codex");
  });

  it("refuses a provider name that is not a plain name", () => {
    const out = runScript("x; touch pwned\n");
    expect(out).toContain("not a provider name");
    expect(out).not.toContain("pi auth login");
  });

  it("quotes paths for the shell", () => {
    expect(shellQuote("/Applications/Pi Desk.app/it's")).toBe("'/Applications/Pi Desk.app/it'\\''s'");
  });
});
