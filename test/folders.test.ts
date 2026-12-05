/**
 * Folders added to a conversation: what may be added, how the permission gate
 * learns of them, what the gate then allows, and how the server keeps, restores
 * and announces them.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { FOLDERS_FILE_ENV, MAX_FOLDERS, checkFolder, readFolderList, writeFolderList } from "../src/pi-extension/folder-list.ts";
import { createGate } from "../src/pi-extension/permission-gate.ts";
import type { GateContext } from "../src/pi-extension/permission-gate.ts";
import { evaluate } from "../src/pi-extension/policy.ts";
import { AgentHost, HostError } from "../src/server/agent-host.ts";
import { FolderStore } from "../src/server/folder-store.ts";
import { isToParent } from "../src/server/parent-link.ts";
import { FileService } from "../src/server/reader/file-service.ts";
import { startWebServer } from "../src/server/web-server.ts";
import type { RunningWebServer } from "../src/server/web-server.ts";
import { ReaderService } from "../src/server/reader/reader-service.ts";
import { folderName, formatFolderNote, parseFolderNote } from "../src/shared/folders.ts";
import { parseClientMsg } from "../src/shared/protocol.ts";
import { appReducer } from "../src/shared/state/app-reducer.ts";
import { initialAppState } from "../src/shared/state/app-state.ts";
import { fakeSpawner } from "./helpers/fake-child.ts";
import type { Command, FakeChild } from "./helpers/fake-child.ts";

/** home/ (with a project, a second folder, a secret) and a place for Pi Desk's own files, all under one temp folder. */
let base: string;
let home: string;
let project: string;
let other: string;
let listFile: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "pi-desk-folders-test-")));
  home = join(base, "home");
  project = join(home, "code", "app");
  other = join(home, "code", "library");
  mkdirSync(join(project, "src"), { recursive: true });
  mkdirSync(join(other, "docs"), { recursive: true });
  mkdirSync(join(home, ".ssh"), { recursive: true });
  writeFileSync(join(project, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(other, "docs", "guide.md"), "# Guide\n");
  writeFileSync(join(other, "lib.ts"), "export const lib = 2;\n");
  writeFileSync(join(home, ".ssh", "id"), "secret\n");
  listFile = join(base, "pi-desk-private", "folders.json");
});

describe("the note that tells Pi about added folders", () => {
  it("goes in front of the prompt and can be read back out, whatever is in the path", () => {
    const folders = ["/Users/me/code/library", '/tmp/odd "name", with [brackets].'];
    const text = formatFolderNote(folders, "what is in the library?");
    expect(text.startsWith("[Folders added to this conversation: ")).toBe(true);
    expect(parseFolderNote(text)).toEqual({ folders, message: "what is in the library?" });
  });

  it("says so when the last folder was removed", () => {
    expect(parseFolderNote(formatFolderNote([], "carry on"))).toEqual({ folders: [], message: "carry on" });
  });

  it("leaves an ordinary message alone, including one that only looks similar", () => {
    expect(parseFolderNote("hello")).toEqual({ folders: null, message: "hello" });
    const fake = "[Folders added to this conversation: not json. Files in them need their full path.]\n\nhi";
    expect(parseFolderNote(fake)).toEqual({ folders: null, message: fake });
  });

  it("names a folder by its last part", () => {
    expect(folderName("/Users/me/code/library")).toBe("library");
    expect(folderName("/Users/me/code/library/")).toBe("library");
    expect(folderName("/")).toBe("/");
  });
});

describe("which folders may be added", () => {
  it("accepts a real folder and reports where it really is", () => {
    symlinkSync(other, join(base, "link-to-library"));
    expect(checkFolder(other, home)).toEqual({ ok: true, real: other });
    expect(checkFolder(join(base, "link-to-library"), home)).toEqual({ ok: true, real: other });
  });

  it("refuses the home folder and anything that contains it", () => {
    expect(checkFolder(home, home)).toMatchObject({ ok: false, problem: expect.stringContaining("is your home folder") });
    expect(checkFolder(base, home)).toMatchObject({ ok: false, problem: expect.stringContaining("contains your home folder") });
    expect(checkFolder("/", home)).toMatchObject({ ok: false });
  });

  it("refuses a file, a missing folder and a path that is not a full path", () => {
    expect(checkFolder(join(other, "lib.ts"), home)).toMatchObject({ ok: false, problem: expect.stringContaining("is a file") });
    expect(checkFolder(join(home, "nope"), home)).toMatchObject({ ok: false, problem: expect.stringContaining("does not exist") });
    expect(checkFolder("code/library", home)).toMatchObject({ ok: false });
    expect(checkFolder("~/code", home)).toMatchObject({ ok: false });
  });
});

describe("the list the gate reads", () => {
  it("round-trips for the session it was written for", () => {
    writeFolderList(listFile, "s1", [other]);
    expect(readFolderList(listFile, "s1", home)).toEqual({ folders: [other], readOnly: [], sealed: [dirname(listFile)] });
    expect(readFileSync(listFile, "utf8")).toBe(`${JSON.stringify({ sessionId: "s1", folders: [other] })}\n`);
  });

  it("gives another session nothing", () => {
    writeFolderList(listFile, "s1", [other]);
    expect(readFolderList(listFile, "s2", home).folders).toEqual([]);
  });

  it("drops what should never have been in it: the home folder, files, missing folders, repeats", () => {
    writeFolderList(listFile, "s1", [home, join(other, "lib.ts"), join(home, "gone"), other, other, "relative/path"]);
    expect(readFolderList(listFile, "s1", home).folders).toEqual([other]);
  });

  it("reads as empty, never throws, when there is no file, no setting or nonsense in the file", () => {
    expect(readFolderList(undefined, "s1", home)).toEqual({ folders: [], readOnly: [], sealed: [] });
    expect(readFolderList(listFile, "s1", home).folders).toEqual([]);
    mkdirSync(dirname(listFile), { recursive: true });
    for (const junk of ["", "not json", "[]", "null", '{"sessionId":"s1"}', '{"sessionId":"s1","folders":"/etc"}']) {
      writeFileSync(listFile, junk);
      expect(readFolderList(listFile, "s1", home).folders, junk).toEqual([]);
    }
  });
});

describe("what the policy allows once a folder is added", () => {
  const env = () => ({ cwd: project, home, folders: [other], sealed: [dirname(listFile)] });
  const none = new Set<string>();

  it("reads there without asking, and asks before a change, exactly as in the project", () => {
    expect(evaluate("read", { path: join(other, "lib.ts") }, env(), none)).toEqual({ action: "allow", standing: false, path: join(other, "lib.ts") });
    expect(evaluate("grep", { pattern: "x", path: other }, env(), none)).toMatchObject({ action: "allow" });
    expect(evaluate("edit", { path: join(other, "lib.ts"), edits: [] }, env(), none)).toMatchObject({ action: "ask", kind: "change", path: join(other, "lib.ts") });
    expect(evaluate("write", { path: join(other, "new.md"), content: "x" }, env(), none)).toMatchObject({ action: "ask", kind: "change" });
  });

  it("still blocks everywhere else, and tells Pi the user can add a folder", () => {
    const blocked = evaluate("read", { path: join(home, ".ssh", "id") }, env(), none);
    expect(blocked).toMatchObject({ action: "block" });
    const reason = (blocked as { reason: string }).reason;
    expect(reason).toContain(other);
    expect(reason).toContain("add a folder to this conversation");
    expect(evaluate("read", { path: join(other, "..", "..", ".ssh", "id") }, env(), none)).toMatchObject({ action: "block" });
  });

  it("blocks the same path when the folder is not added", () => {
    expect(evaluate("read", { path: join(other, "lib.ts") }, { cwd: project, home }, none)).toMatchObject({ action: "block" });
  });

  it("judges a link inside an added folder by where it leads", () => {
    symlinkSync(join(home, ".ssh"), join(other, "keys"));
    expect(evaluate("read", { path: join(other, "keys", "id") }, env(), none)).toMatchObject({ action: "block" });
  });

  it("never lets a file tool touch the list itself, even when the folder holding it was added", () => {
    writeFolderList(listFile, "s1", [other]);
    const wide = { cwd: project, home, folders: [other, dirname(listFile)], sealed: [dirname(listFile)] };
    expect(evaluate("read", { path: listFile }, wide, none)).toMatchObject({ action: "block" });
    expect(evaluate("write", { path: listFile, content: "{}" }, wide, new Set(["change"]))).toMatchObject({ action: "block" });
    expect(evaluate("write", { path: join(dirname(listFile), "folders.json.next"), content: "{}" }, wide, new Set(["change"]))).toMatchObject({ action: "block" });
  });

  it("keeps relative paths in the project folder", () => {
    expect(evaluate("read", { path: "src/a.ts" }, env(), none)).toMatchObject({ action: "allow", path: join(project, "src", "a.ts") });
    expect(evaluate("read", { path: "lib.ts" }, env(), none)).toMatchObject({ action: "allow", path: join(project, "lib.ts") });
  });
});

describe("the gate and a folder added in the middle of a run", () => {
  it("reads the list before every call: blocked, then allowed, then blocked again", async () => {
    const statuses: string[] = [];
    const ctx: GateContext = {
      cwd: project,
      hasUI: true,
      ui: { select: async () => "deny", setStatus: (_key, text) => void statuses.push(text ?? "") },
      sessionManager: { getSessionId: () => "s1" },
    };
    const gate = createGate({ foldersFor: (sessionId) => readFolderList(listFile, sessionId, home) });
    const read = () => gate({ toolCallId: "t", toolName: "read", input: { path: join(other, "lib.ts") } }, ctx);

    expect(await read()).toMatchObject({ block: true });
    writeFolderList(listFile, "s1", [other]);
    expect(await read()).toBeUndefined();
    writeFolderList(listFile, "s1", []);
    expect(await read()).toMatchObject({ block: true });
  });
});

describe("remembering a session's folders", () => {
  it("keeps them per session, in one file, and forgets a session whose list is emptied", () => {
    const file = join(base, "state", "session-folders.json");
    const store = new FolderStore(file);
    store.save("s1", [other]);
    store.save("s2", [project, other]);
    expect(new FolderStore(file).load("s1")).toEqual([other]);
    expect(new FolderStore(file).load("s2")).toEqual([project, other]);
    expect(store.load("unknown")).toEqual([]);
    store.save("s1", []);
    expect(Object.keys(JSON.parse(readFileSync(file, "utf8")) as object)).toEqual(["s2"]);
  });

  it("treats a damaged file as empty", () => {
    const file = join(base, "state", "session-folders.json");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "{ not json");
    const store = new FolderStore(file);
    expect(store.load("s1")).toEqual([]);
    store.save("s1", [other]);
    expect(store.load("s1")).toEqual([other]);
  });
});

describe("the agent host and added folders", () => {
  function host(options: { noFolder?: boolean; store?: FolderStore; sessions?: string[] } = {}) {
    const sessions = options.sessions ?? ["s1"];
    let current = 0;
    const spawner = fakeSpawner((child: FakeChild) => {
      child.onCommand = (c: Command) => {
        if (c.type === "get_state") {
          child.announceGate();
          child.ok(c, { sessionId: sessions[current], thinkingLevel: "off", isStreaming: false });
        } else if (c.type === "get_messages") child.ok(c, { messages: [] });
        else if (c.type === "new_session") {
          current = Math.min(current + 1, sessions.length - 1);
          child.ok(c, { cancelled: false });
        } else if (c.type === "prompt") child.ok(c, { disposition: "started" });
        else child.ok(c);
      };
    });
    const seen: string[][] = [];
    const agent = new AgentHost({
      projectDir: project,
      spawn: spawner.spawn,
      launch: () => ({ command: "pi", args: [], env: { PI_OFFLINE: "1" } }),
      shutdownGraceMs: 20,
      startupTimeoutMs: 200,
      gateTimeoutMs: 100,
      foldersFile: listFile,
      onFolders: (folders) => void seen.push([...folders]),
      ...(options.noFolder ? { noFolder: true } : {}),
      ...(options.store ? { folderStore: options.store } : {}),
    });
    const prompts = () => spawner.children[0]!.received.filter((c) => c.type === "prompt").map((c) => String(c["message"]));
    return { agent, seen, prompts, ...spawner };
  }

  it("starts Pi with the place of the list in its environment, beside what the launch already set", async () => {
    const { agent, calls } = host();
    await agent.start();
    expect(calls[0]!.env[FOLDERS_FILE_ENV]).toBe(listFile);
    expect(calls[0]!.env["PI_OFFLINE"]).toBe("1");
    await agent.stop();
  });

  it("adds a folder: the gate's file, the state and the reader all learn of it", async () => {
    const { agent, seen } = host();
    await agent.start();
    agent.addFolder(other);
    expect(agent.getState().folders).toEqual([other]);
    expect(readFolderList(listFile, "s1", home).folders).toEqual([other]);
    expect(seen.at(-1)).toEqual([other]);
    agent.addFolder(other); // twice is once
    expect(agent.getState().folders).toEqual([other]);
    agent.removeFolder(other);
    expect(agent.getState().folders).toEqual([]);
    expect(readFolderList(listFile, "s1", home).folders).toEqual([]);
    await agent.stop();
  });

  it("refuses what must not be added, and changes nothing when it does", async () => {
    const { agent } = host();
    await agent.start();
    expect(() => agent.addFolder(join(home, "nope"))).toThrow(HostError);
    expect(() => agent.addFolder(join(other, "lib.ts"))).toThrow(/is a file/);
    expect(() => agent.addFolder(join(project, "src"))).toThrow(/inside the project folder/);
    expect(() => agent.addFolder("library")).toThrow(HostError);
    expect(agent.getState().folders).toEqual([]);
    await agent.stop();
  });

  it("refuses before the agent is ready", () => {
    const { agent } = host();
    expect(() => agent.addFolder(other)).toThrow(/not running/);
  });

  it("allows only so many", async () => {
    const { agent } = host();
    await agent.start();
    for (let i = 0; i < MAX_FOLDERS; i++) {
      mkdirSync(join(base, `extra-${i}`));
      agent.addFolder(join(base, `extra-${i}`));
    }
    expect(() => agent.addFolder(other)).toThrow(/at most/);
    await agent.stop();
  });

  it("tells Pi with the next prompt, once, and again when the list changes", async () => {
    const { agent, prompts } = host();
    await agent.start();
    await agent.prompt("first");
    agent.addFolder(other);
    await agent.prompt("second");
    await agent.prompt("third");
    agent.removeFolder(other);
    await agent.prompt("fourth");
    expect(prompts()).toEqual(["first", formatFolderNote([other], "second"), "third", formatFolderNote([], "fourth")]);
    await agent.stop();
  });

  it("in a conversation without a project, a folder inside Pi's own working folder can still be added", async () => {
    const { agent } = host({ noFolder: true });
    await agent.start();
    expect(agent.getState().project).toEqual({ cwd: project, noFolder: true });
    agent.addFolder(join(project, "src"));
    expect(agent.getState().folders).toEqual([join(project, "src")]);
    await agent.stop();
  });

  it("keeps each session's folders apart and brings them back when the session is opened again", async () => {
    const store = new FolderStore(join(base, "state", "session-folders.json"));
    const first = host({ store, sessions: ["s1", "s2"] });
    await first.agent.start();
    first.agent.addFolder(other);
    await first.agent.newSession();
    expect(first.agent.getState().folders).toEqual([]); // a new conversation starts with none
    expect(readFolderList(listFile, "s2", home).folders).toEqual([]);
    expect(readFolderList(listFile, "s1", home).folders).toEqual([]); // the gate's file now speaks for s2 only
    await first.agent.stop();

    const again = host({ store, sessions: ["s1"] });
    await again.agent.start();
    expect(again.agent.getState().folders).toEqual([other]);
    expect(readFolderList(listFile, "s1", home).folders).toEqual([other]);
    await again.agent.prompt("hello again");
    expect(again.prompts()).toEqual([formatFolderNote([other], "hello again")]); // a reopened session is told again
    await again.agent.stop();
  });

  it("without a store, a new session still starts with none, and a restart of the same session keeps them", async () => {
    const { agent } = host({ sessions: ["s1", "s2"] });
    await agent.start();
    agent.addFolder(other);
    await agent.restart(); // same session, new Pi process
    expect(agent.getState().folders).toEqual([other]);
    expect(readFolderList(listFile, "s1", home).folders).toEqual([other]);
    await agent.newSession();
    expect(agent.getState().folders).toEqual([]);
    expect(readFolderList(listFile, "s2", home).folders).toEqual([]);
    await agent.stop();
  });

  it("drops a remembered folder that has since gone", async () => {
    const store = new FolderStore(join(base, "state", "session-folders.json"));
    store.save("s1", [other, join(home, "deleted-since")]);
    const { agent } = host({ store });
    await agent.start();
    expect(agent.getState().folders).toEqual([other]);
    await agent.stop();
  });
});

describe("who may name the folder", () => {
  let running: RunningWebServer | null = null;
  afterEach(async () => {
    await running?.close();
    running = null;
  });

  /** A server with one page connected. `ask` sends a message and resolves with the server's verdict on it. */
  async function served(chooseFolder?: () => void) {
    const spawner = fakeSpawner((child: FakeChild) => {
      child.onCommand = (c: Command) => {
        if (c.type === "get_state") {
          child.announceGate();
          child.ok(c, { sessionId: "s1", thinkingLevel: "off", isStreaming: false });
        } else if (c.type === "get_messages") child.ok(c, { messages: [] });
        else child.ok(c);
      };
    });
    const agent = new AgentHost({ projectDir: project, spawn: spawner.spawn, launch: () => ({ command: "pi", args: [], env: {} }), shutdownGraceMs: 20, foldersFile: listFile });
    await agent.start();
    const clientDir = join(base, "client");
    mkdirSync(clientDir, { recursive: true });
    writeFileSync(join(clientDir, "index.html"), "<!doctype html>");
    running = await startWebServer({ port: 0, agent, clientDir, dev: false, token: "tok", ...(chooseFolder ? { chooseFolder } : {}) });
    const port = running.port;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Origin: `http://127.0.0.1:${port}`, Cookie: `pidesk_${port}=tok` } });
    const results = new Map<string, (msg: { ok: boolean; error?: string }) => void>();
    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString()) as { kind: string; reqId?: string; ok: boolean; error?: string };
      if (msg.kind === "result" && msg.reqId) results.get(msg.reqId)?.(msg);
    });
    await new Promise((resolve) => ws.once("open", resolve));
    let n = 0;
    const ask = (message: Record<string, unknown>) =>
      new Promise<{ ok: boolean; error?: string }>((resolve) => {
        const reqId = `q${++n}`;
        results.set(reqId, resolve);
        ws.send(JSON.stringify({ reqId, ...message }));
      });
    return { agent, ask, close: () => ws.close() };
  }

  it("in the app, the page can only ask for the dialog; a path it sends is refused", async () => {
    let dialogs = 0;
    const { agent, ask, close } = await served(() => void dialogs++);
    expect(await ask({ kind: "add_folder", path: other })).toMatchObject({ ok: false, error: expect.stringContaining("the app asks which folder") });
    expect(agent.getState().folders).toEqual([]);
    expect(await ask({ kind: "choose_folder" })).toEqual(expect.objectContaining({ ok: true }));
    expect(dialogs).toBe(1);
    expect(agent.getState().folders).toEqual([]); // asking for the dialog adds nothing by itself
    close();
    await agent.stop();
  });

  it("in the browser form there is no dialog, so the page sends the path, and the server checks it", async () => {
    const { agent, ask, close } = await served();
    expect(await ask({ kind: "choose_folder" })).toMatchObject({ ok: false, error: expect.stringContaining("no folder dialog") });
    // The real home folder of whoever runs the tests: only looked at, and refused.
    expect(await ask({ kind: "add_folder", path: homedir() })).toMatchObject({ ok: false, error: expect.stringContaining("home folder") });
    expect(await ask({ kind: "add_folder", path: other })).toMatchObject({ ok: true });
    expect(agent.getState().folders).toEqual([other]);
    expect(await ask({ kind: "remove_folder", path: other })).toMatchObject({ ok: true });
    expect(agent.getState().folders).toEqual([]);
    close();
    await agent.stop();
  });
});

describe("what the page may send about folders", () => {
  const parse = (value: Record<string, unknown>) => parseClientMsg(JSON.stringify({ reqId: "r1", ...value }));

  it("may ask for the dialog, add by path, and remove", () => {
    expect(parse({ kind: "choose_folder" })).toEqual({ kind: "choose_folder", reqId: "r1" });
    expect(parse({ kind: "add_folder", path: "/a/b" })).toEqual({ kind: "add_folder", reqId: "r1", path: "/a/b" });
    expect(parse({ kind: "remove_folder", path: "/a/b" })).toEqual({ kind: "remove_folder", reqId: "r1", path: "/a/b" });
  });

  it("is refused without a path, or with one that is not text", () => {
    expect(parse({ kind: "add_folder" })).toBeNull();
    expect(parse({ kind: "add_folder", path: "" })).toBeNull();
    expect(parse({ kind: "remove_folder", path: ["/a"] })).toBeNull();
    expect(parse({ kind: "add_folder", path: "x".repeat(5000) })).toBeNull();
  });

  it("the app accepts the server's request for the folder dialog", () => {
    expect(isToParent({ type: "choose-folder" })).toBe(true);
    expect(isToParent({ type: "choose-anything" })).toBe(false);
  });
});

describe("the state and the reader", () => {
  it("replaces the list of folders as a whole", () => {
    const state = appReducer(initialAppState({ cwd: project }), { type: "folders_changed", folders: [other] });
    expect(state.folders).toEqual([other]);
    expect(appReducer(state, { type: "folders_changed", folders: [] }).folders).toEqual([]);
  });

  it("opens files of an added folder, and of no other place", () => {
    const files = new FileService(project);
    expect(() => files.read(join(other, "lib.ts"))).toThrow(/outside the project folder/);
    files.setFolders([other]);
    expect(files.read(join(other, "lib.ts")).text).toBe("export const lib = 2;\n");
    expect(() => files.read(join(home, ".ssh", "id"))).toThrow(/outside the project folder/);
    files.setFolders([]);
    expect(() => files.read(join(other, "lib.ts"))).toThrow(/outside the project folder/);
  });

  it("lists the project's files by short path and an added folder's by full path", async () => {
    const reader = new ReaderService(project);
    try {
      expect(await reader.answer({ type: "files" })).toEqual(["src/a.ts"]);
      reader.setFolders([other]);
      expect((await reader.answer({ type: "files" })).sort()).toEqual([join(other, "docs", "guide.md"), join(other, "lib.ts"), "src/a.ts"].sort());
    } finally {
      await reader.stop();
    }
  });
});
