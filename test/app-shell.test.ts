import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { CHROMIUM_SWITCHES, WEB_PREFERENCES, helperBinary, isOurServer, mayNavigate, mayOpenExternally, mayRequest, parseAppArgs } from "../src/app/guards.ts";
import { MAX_RECENTS, addRecent, loadRecents, saveRecents } from "../src/app/recents.ts";
import { ServerStartError, startServer } from "../src/app/server-process.ts";
import type { RunningServer } from "../src/app/server-process.ts";
import { runAppCheck } from "../scripts/app-check.ts";

const ORIGIN = "http://127.0.0.1:4317";

describe("window lock-down rules", () => {
  it("recognises our own server, including its WebSocket", () => {
    for (const url of [`${ORIGIN}/`, `${ORIGIN}/?t=abc`, `${ORIGIN}/assets/app.js`, "ws://127.0.0.1:4317/ws"]) {
      expect(isOurServer(url, ORIGIN), url).toBe(true);
    }
  });

  it("refuses every other address, however similar it looks", () => {
    const others = [
      "https://example.com/",
      "http://127.0.0.1:4318/", // another port: another program
      "https://127.0.0.1:4317/", // another scheme
      "http://localhost:4317/", // a name, not the address we bound
      "http://127.0.0.1:4317.example.com/",
      "http://127.0.0.1:4317@example.com/", // "user info" trick: the host is example.com
      "http://example.com/?http://127.0.0.1:4317/",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "not a url",
      "",
    ];
    for (const url of others) {
      expect(isOurServer(url, ORIGIN), url).toBe(false);
      expect(mayNavigate(url, ORIGIN), url).toBe(false);
      expect(mayRequest(url, ORIGIN), url).toBe(false);
    }
  });

  it("hands only web links and Obsidian note opens to the OS", () => {
    for (const url of ["https://developer.mozilla.org/en-US/", "http://127.0.0.1:3000/", "obsidian://open?vault=Notes&file=2027%20Roadmap", "obsidian://open?path=%2Fnotes%2Fplan.md"]) expect(mayOpenExternally(url), url).toBe(true);
    for (const url of ["file:///etc/passwd", "javascript:alert(1)", "mailto:a@b.c", "data:text/html,hi", "https://", "not a url", "", "obsidian://new?file=x", "obsidian://open?file=", "obsidian://open@new?file=x", "obsidian://open/other?file=x"]) expect(mayOpenExternally(url), url).toBe(false);
  });

  it("allows nothing to be navigated to before a server exists", () => {
    expect(mayNavigate(`${ORIGIN}/`, null)).toBe(false);
    expect(mayRequest(`${ORIGIN}/`, null)).toBe(false);
  });

  it("lets the page use content it already holds, and the built-in inspector", () => {
    for (const url of ["data:text/html,hi", "blob:http://127.0.0.1:4317/1b2c", "devtools://devtools/bundled/inspector.html", "about:blank"]) {
      expect(mayRequest(url, null), url).toBe(true);
      expect(mayNavigate(url, ORIGIN), url).toBe(false); // usable as content, never as a destination
    }
  });

  it("gives the page no Node access, its own sandbox, and no spell-check service", () => {
    expect(WEB_PREFERENCES).toMatchObject({ contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false, spellcheck: false, webSecurity: true });
  });

  it("stops the browser side from resolving any host name except the loopback", () => {
    const rules = new Map(CHROMIUM_SWITCHES.map(([name, value]) => [name, value]));
    expect(rules.get("host-resolver-rules")).toBe("MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost");
    // And anything addressed by number goes to a proxy that is not there; only this machine is reached directly.
    expect(rules.get("proxy-server")).toBe("127.0.0.1:9");
    expect(rules.get("proxy-bypass-list")).toBe("127.0.0.1;localhost");
    expect(rules.has("disable-crash-reporter")).toBe(true);
    for (const name of ["disable-background-networking", "disable-component-update", "disable-sync", "no-pings"]) expect(rules.has(name), name).toBe(true);
  });
});

describe("which program runs the server and the agent", () => {
  it("is the app's background-only helper, never its main program", () => {
    expect(helperBinary("/Applications/Pi Desk.app/Contents/MacOS/Electron")).toBe("/Applications/Pi Desk.app/Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper");
    expect(helperBinary("/x/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron")).toBe("/x/node_modules/electron/dist/Electron.app/Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper");
  });

  it("has no answer outside an app bundle", () => {
    expect(helperBinary("/usr/local/bin/node")).toBeNull();
    expect(helperBinary("/Applications/Pi Desk.app/Contents/Resources/Electron")).toBeNull();
  });
});

describe("parseAppArgs", () => {
  it("reads our flags and ignores Chromium's", () => {
    const argv = ["/Apps/Pi Desk.app/Contents/MacOS/Electron", "--no-sandbox-and-elevated", "--project", "/code/my app", "--node", "/usr/local/bin/node", "--demo"];
    expect(parseAppArgs(argv)).toEqual({ project: "/code/my app", node: "/usr/local/bin/node", demo: true, fresh: false });
  });

  it("treats a flag with no value as absent, rather than swallowing the next flag", () => {
    expect(parseAppArgs(["electron", "--project", "--demo"])).toEqual({ demo: true, fresh: false });
    expect(parseAppArgs(["electron", "--project", "--new"])).toEqual({ demo: false, fresh: true });
    expect(parseAppArgs(["electron"])).toEqual({ demo: false, fresh: false });
  });
});

describe("recent projects", () => {
  let dir: string;
  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-desk-recents-")));
    for (const name of ["a", "b", "c"]) mkdirSync(join(dir, name));
  });
  const file = () => join(dir, "state", "recent-projects.json");

  it("puts the newest first, without duplicates, and keeps a bounded number", () => {
    expect(addRecent(["/a", "/b"], "/c")).toEqual(["/c", "/a", "/b"]);
    expect(addRecent(["/a", "/b", "/c"], "/b")).toEqual(["/b", "/a", "/c"]);
    const many = Array.from({ length: 30 }, (_, i) => `/p${i}`).reduce(addRecent, [] as string[]);
    expect(many).toHaveLength(MAX_RECENTS);
    expect(many[0]).toBe("/p29");
  });

  it("round-trips through the file, creating its folder", () => {
    saveRecents(file(), [join(dir, "a"), join(dir, "b")]);
    expect(loadRecents(file())).toEqual([join(dir, "a"), join(dir, "b")]);
  });

  it("drops folders that no longer exist, and entries that are not paths", () => {
    writeFileSync(file(), JSON.stringify([join(dir, "a"), join(dir, "gone"), 7, null, join(dir, "a"), join(dir, "c")]));
    expect(loadRecents(file())).toEqual([join(dir, "a"), join(dir, "c")]);
  });

  it("treats a missing or damaged file as an empty list", () => {
    expect(loadRecents(join(dir, "nope.json"))).toEqual([]);
    writeFileSync(file(), "{ not json");
    expect(loadRecents(file())).toEqual([]);
    writeFileSync(file(), '{"a":1}');
    expect(loadRecents(file())).toEqual([]);
  });
});

describe("the server as the app's child process", () => {
  let running: RunningServer | undefined;
  afterEach(async () => {
    await running?.stop();
    running = undefined;
  });
  const project = () => {
    const dir = join(realpathSync(mkdtempSync(join(tmpdir(), "pi-desk-child-"))), "project");
    mkdirSync(dir);
    return dir;
  };

  it("starts for a folder and hands back the address to open, token included", async () => {
    const dir = project();
    let output = "";
    running = await startServer({ projectDir: dir, node: process.execPath, demo: true, onOutput: (text) => (output += text) });
    expect(running.projectDir).toBe(dir);
    expect(running.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?t=[\w-]{20,}$/);
    // The page behind that address is ours.
    const page = await fetch(running.url, { redirect: "manual" });
    expect(page.status).toBe(302);
    // The token is handed over privately; it is not in what gets written to the log file.
    const token = new URL(running.url).searchParams.get("t")!;
    expect(output).toContain("Pi Desk server is running");
    expect(output).not.toContain(token);
  }, 20_000);

  it("stops when asked, and reports that it has gone", async () => {
    running = await startServer({ projectDir: project(), node: process.execPath, demo: true });
    const url = running.url;
    await running.stop();
    expect(await running.exited).toMatchObject({ code: 0 });
    await expect(fetch(url)).rejects.toThrow();
  }, 20_000);

  it("explains itself when the folder is not acceptable", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "pi-desk-home-")));
    const saved = process.env["HOME"];
    process.env["HOME"] = home; // the child inherits this: `home` is now "the home folder"
    try {
      await expect(startServer({ projectDir: home, node: process.execPath, demo: true })).rejects.toThrow(/is your home folder/);
      await expect(startServer({ projectDir: home, node: process.execPath, demo: true })).rejects.toBeInstanceOf(ServerStartError);
    } finally {
      process.env["HOME"] = saved;
    }
  }, 20_000);

  it("fails clearly when the program to run it with does not exist", async () => {
    await expect(startServer({ projectDir: project(), node: "/nonexistent/node", demo: true })).rejects.toThrow(/Could not start the Pi Desk server/);
  }, 20_000);
});

describe.runIf(process.platform === "darwin")("the app itself, started hidden", () => {
  it("shows the UI and refuses everything the lock-down forbids", async () => {
    const result = await runAppCheck();
    expect(result.checks.map((c) => `${c.ok ? "PASS" : "FAIL"} ${c.name}`)).toEqual([
      "PASS the window shows the Pi Desk UI, connected to its server",
      "PASS nothing the app starts shows up in the Dock as an app of its own",
      "PASS the page has no Node or Electron access",
      "PASS the page cannot open another window",
      "PASS device permissions are refused",
      "PASS requests from any browser session to any other address are cancelled",
      "PASS the browser side of the app cannot look up any host name",
      "PASS anything not on this machine would be sent to a proxy that does not exist",
      "PASS our own server on 127.0.0.1 is still reachable",
      "PASS the reader opens a project file with colouring and an outline from the language server",
      "PASS what the reader shows is offered to go with the next prompt",
      "PASS the reader refuses a file outside the project",
      "PASS the File menu offers Open Folder (⌘O) and Open Recent",
      "PASS opening another project replaces the server and the page",
      "PASS the attach button opens the app's dialog at the Desktop and the chosen image is attached",
      "PASS Add folder asks the app's dialog once and the chosen folder joins the conversation",
      "PASS the page cannot navigate away from our server",
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.screenshot).not.toBeNull();
    expect(readFileSync(result.screenshot!).subarray(1, 4).toString()).toBe("PNG");
  }, 90_000);

  it("opened with no project, as from the Dock, goes straight to a conversation and takes a folder later", async () => {
    // Hidden, so a folder dialog at start would never be answered: the check passing shows there is none.
    const result = await runAppCheck({ noProject: true, fromDock: true });
    expect(result.checks.map((c) => `${c.ok ? "PASS" : "FAIL"} ${c.name}`)).toEqual([
      "PASS the window shows the Pi Desk UI, connected to its server",
      "PASS nothing the app starts shows up in the Dock as an app of its own",
      "PASS started without a project, the app opens a conversation and asks for no folder",
      "PASS Add folder asks the app's dialog once and the chosen folder joins the conversation",
    ]);
    expect(result.exitCode).toBe(0);
  }, 90_000);

  // The recording runs without projects, so the sidebar checks skip themselves in the runs above. This one has
  // projects (the real Pi, started but sent no prompt: no model is called), and the list is exact: a sidebar
  // check that skipped itself, or a New project that showed nothing, fails here.
  it("with projects, New project shows the project in the sidebar at once, even for a folder another project links", async () => {
    const result = await runAppCheck({ realPi: true, noProject: true, fromDock: true });
    expect(result.checks.map((c) => `${c.ok ? "PASS" : "FAIL"} ${c.name}${c.ok ? "" : ` — ${c.detail}`}`)).toEqual([
      "PASS the window shows the Pi Desk UI, connected to its server",
      "PASS nothing the app starts shows up in the Dock as an app of its own",
      "PASS started without a project, the app opens a conversation and asks for no folder",
      "PASS Add folder asks the app's dialog once and the chosen folder joins the conversation",
      "PASS New workspace asks the app's dialog once and the chosen folder becomes a workspace",
      "PASS Open project with a folder another project links shows the new project at once, with its first thread",
      "PASS Open project again selects a fresh thread, without the unused one before it or a second project",
    ]);
    expect(result.exitCode).toBe(0);
  }, 90_000);
});
