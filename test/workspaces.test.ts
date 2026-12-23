/**
 * Workspaces, threads and the knowledge base: the store, the git worktrees,
 * read-only folders in the policy, the artifact listing, and the hub that
 * ties them to one Pi per thread. No model and no real Pi: the hub's hosts
 * run a scripted stand-in.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { readFolderList, writeFolderList } from "../src/pi-extension/folder-list.ts";
import { evaluate } from "../src/pi-extension/policy.ts";
import type { PolicyEnv } from "../src/pi-extension/policy.ts";
import { AgentHost } from "../src/server/agent-host.ts";
import { BlobStore } from "../src/server/blob-store.ts";
import { kbFile, listArtifacts, memoryPlaces, readArtifactText, readExplainer, resolveKbRoot, workDir } from "../src/server/knowledge.ts";
import { NARRATION_VOICE, buildNarration, findKokoroPython } from "../src/server/narration.ts";
import type { RunPython } from "../src/server/narration.ts";
import { contextParts, memoryFiles } from "../src/server/overview.ts";
import type { StoredSession } from "../src/server/session-list.ts";
import { ThreadHub, activityOf } from "../src/server/thread-hub.ts";
import type { HostSpec } from "../src/server/thread-hub.ts";
import { startWebServer } from "../src/server/web-server.ts";
import type { RunningWebServer } from "../src/server/web-server.ts";
import { MAX_THREADS, WorkspaceStore } from "../src/server/workspace-store.ts";
import { changedFiles, currentBranch } from "../src/server/worktrees.ts";
import { readConversation } from "../src/server/archived.ts";
import { formatFolderNote, formatMemoryNote, parseMemoryNote, parsePromptNotes } from "../src/shared/folders.ts";
import { DEFAULT_THREAD_TITLE, NO_FOLDER_WORKSPACE, defaultMemoryProject, reviewQueue, parseExplainerScript, readingSeconds, slugify, titleFromMessage } from "../src/shared/hub.ts";
import type { HubState } from "../src/shared/hub.ts";
import { encodeAsk } from "../src/shared/permission-wire.ts";
import { PROTOCOL_VERSION, parseClientMsg, parseServerMsg } from "../src/shared/protocol.ts";
import type { ServerMsg } from "../src/shared/protocol.ts";
import { parseQuery } from "../src/shared/queries.ts";
import { initialAppState } from "../src/shared/state/app-state.ts";
import { initialUiState, uiReducer } from "../src/client/state/ui-reducer.ts";
import { assistantMessage, userMessage } from "./helpers/events.ts";
import { fakeSpawner, flush, until } from "./helpers/fake-child.ts";
import type { FakeChild } from "./helpers/fake-child.ts";

let base: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "pi-desk-ws-")));
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const dir = (...parts: string[]): string => {
  const path = join(base, ...parts);
  mkdirSync(path, { recursive: true });
  return path;
};
const file = (path: string, text: string): string => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
  return path;
};

/** A git repository with one commit, in `base/<name>`. */
function repo(name: string): string {
  const path = dir(name);
  const git = (...args: string[]) => execFileSync("git", ["-C", path, "-c", "user.name=Test", "-c", "user.email=test", "-c", "commit.gpgsign=false", ...args], { stdio: "pipe" });
  git("init", "-q", "-b", "main");
  writeFileSync(join(path, "a.txt"), "a\n");
  git("add", "a.txt");
  git("commit", "-q", "-m", "first");
  return path;
}

/**
 * A worktree of `repoPath` on a new branch, made with git as a person would make one. Pi Desk makes none
 * itself; a thread that works in one is shown with its repository and branch all the same.
 */
function worktree(repoPath: string, topic: string, branch: string): string {
  const path = join(base, ".worktrees", basename(repoPath), topic);
  execFileSync("git", ["-C", repoPath, "worktree", "add", "-q", "-b", branch, path], { stdio: "pipe" });
  return path;
}

// ---- small pure things ---------------------------------------------------------

describe("names", () => {
  it("makes a folder name out of a title", () => {
    expect(slugify("Offline save & sync!")).toBe("offline-save-sync");
    expect(slugify("  ")).toBe("thread");
    expect(slugify("../../etc/passwd")).toBe("etc-passwd");
    expect(slugify("one two three four five six seven eight")).toBe("one-two-three-four-five-six");
    expect(slugify("Ünïcödé")).toMatch(/^[a-z0-9-]+$/);
  });

  it("takes a thread's title from the first message, without what the app put in front", () => {
    expect(titleFromMessage('[Folders added to this conversation: "/x". Files in them need their full path.]\n\n[Viewing src/a.ts:3]\n\nWhy is this slow?\nmore')).toBe("Why is this slow?");
    expect(titleFromMessage("x".repeat(200)).length).toBeLessThanOrEqual(70);
    expect(titleFromMessage("")).toBe("");
  });

});

describe("the explainer script", () => {
  it("keeps what is well formed and drops the rest", () => {
    const parsed = parseExplainerScript({
      title: "T",
      scenes: [
        { id: "one", title: "One", image: "one.svg", beats: [{ text: "Hello." }, { text: "" }, { text: "Pi Desk.", say: "Pie Desk." }, "junk"] },
        { id: "one", title: "", beats: [{ text: "Same id." }] },
        { id: "Bad Id", image: "../../secret.svg", beats: [{ text: "x" }] },
        { id: "empty", beats: [] },
      ],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.script.scenes.map((s) => s.id)).toEqual(["one", "scene-2", "scene-3"]);
    expect(parsed.script.scenes[0]?.beats).toEqual([{ text: "Hello." }, { text: "Pi Desk.", say: "Pie Desk." }]);
    expect(parsed.script.scenes[0]?.image).toBe("one.svg");
    expect(parsed.script.scenes[2]?.image).toBeUndefined(); // a picture may only be a plain file name beside the script
    expect(parsed.script.scenes[1]?.title).toBe("Scene 2");
  });

  it("says why something is not a script", () => {
    expect(parseExplainerScript(null).ok).toBe(false);
    expect(parseExplainerScript({ scenes: "x" }).ok).toBe(false);
    expect(parseExplainerScript({ scenes: [{ beats: [] }] })).toEqual({ ok: false, problem: "script.json has no scene with a line to say." });
  });

  it("gives a silent line time to be read", () => {
    expect(readingSeconds("One.")).toBe(2.5);
    expect(readingSeconds("word ".repeat(26))).toBeCloseTo(10, 0);
    expect(readingSeconds("word ".repeat(500))).toBe(14);
  });
});

// ---- the store ------------------------------------------------------------------

describe("the workspace store", () => {
  const thread = (id: string, extra: object = {}) => ({ id, workspaceId: "w", title: "T", created: "2026-01-01T00:00:00.000Z", lastActive: "2026-01-01T00:00:00.000Z", cwd: "/p", extras: [], ...extra });
  const workspace = { id: "w", name: "W", folders: ["/p"], kbProject: "w" };

  it("is empty when there is no file, and round-trips what it saved", () => {
    const store = new WorkspaceStore(join(base, "state", "workspaces.json"));
    expect(store.read()).toEqual({ workspaces: [], threads: [] });
    store.mutate((data) => {
      data.workspaces.push(workspace);
      data.threads.push(thread("t1", { extras: [{ path: "/q", access: "read" }], worktree: { repo: "/r", branch: "b" }, topic: "x", sessionFile: "/s.jsonl", sessionId: "s" }));
    });
    const again = new WorkspaceStore(join(base, "state", "workspaces.json")).read();
    expect(again.workspaces).toEqual([workspace]);
    expect(again.threads[0]).toMatchObject({ id: "t1", topic: "x", extras: [{ path: "/q", access: "read" }], worktree: { repo: "/r", branch: "b" }, sessionFile: "/s.jsonl" });
  });

  it("drops records that are not what it wrote, and never widens access", () => {
    const path = file(join(base, "workspaces.json"), JSON.stringify({ workspaces: [workspace, { id: "../x", name: "bad", folders: [], kbProject: "x" }, { id: "none", name: "reserved", folders: [], kbProject: "x" }, { id: "k", name: "bad project", folders: [], kbProject: "../../x" }], threads: [thread("t1", { extras: [{ path: "/q", access: "admin" }, { path: "relative", access: "write" }] }), thread("t1"), thread("t2", { workspaceId: "gone" }), thread("t3", { cwd: "relative" }), thread("t4", { topic: "../up" }), { id: "t5" }] }));
    const data = new WorkspaceStore(path).read();
    expect(data.workspaces.map((w) => w.id)).toEqual(["w"]);
    expect(data.threads.map((t) => t.id)).toEqual(["t1", "t4"]);
    expect(data.threads[0]?.extras).toEqual([{ path: "/q", access: "read" }]); // unknown access is read-only
    expect(data.threads[1]?.topic).toBeUndefined();
  });

  it("moves a file it cannot read aside instead of overwriting it", () => {
    const path = file(join(base, "workspaces.json"), "{ this is not json");
    const store = new WorkspaceStore(path);
    expect(store.read()).toEqual({ workspaces: [], threads: [] });
    store.mutate((data) => void data.workspaces.push(workspace));
    expect(store.read().workspaces).toHaveLength(1);
    const kept = readdirSync(base).find((name) => name.startsWith("workspaces.json.unreadable-"));
    expect(kept && readFileSync(join(base, kept), "utf8")).toBe("{ this is not json");
  });

  it("sees a change another process made between two of its own", () => {
    const path = join(base, "workspaces.json");
    const a = new WorkspaceStore(path);
    const b = new WorkspaceStore(path);
    a.mutate((data) => void data.workspaces.push(workspace));
    b.mutate((data) => void data.threads.push(thread("from-b")));
    a.mutate((data) => void data.threads.push(thread("from-a")));
    expect(a.read().threads.map((t) => t.id)).toEqual(["from-b", "from-a"]);
  });

  it("forgets the archived and the oldest first when there are too many", () => {
    const store = new WorkspaceStore(join(base, "workspaces.json"));
    const saved = store.mutate((data) => {
      data.workspaces.push(workspace);
      data.threads.push(thread("archived", { archived: true, lastActive: "2027-01-01T00:00:00.000Z" }), thread("oldest", { lastActive: "2020-01-01T00:00:00.000Z" }));
      for (let i = 0; i < MAX_THREADS - 1; i++) data.threads.push(thread(`t${i}`));
    });
    expect(saved.threads).toHaveLength(MAX_THREADS);
    expect(saved.threads.some((t) => t.id === "archived")).toBe(false);
    expect(saved.threads.some((t) => t.id === "oldest")).toBe(true);
  });
});

// ---- read-only folders ------------------------------------------------------------

describe("a folder added for reading only", () => {
  const none: ReadonlySet<string> = new Set();
  let env: PolicyEnv;
  let project: string;
  let notes: string;
  let work: string;

  beforeEach(() => {
    project = dir("project");
    notes = dir("kb", "projects", "p");
    work = dir("kb", "projects", "p", "work", "t");
    file(join(notes, "CONTEXT.md"), "c");
    env = { cwd: project, home: dir("home"), folders: [notes, work], readOnly: [notes] };
  });

  it("may be read", () => {
    expect(evaluate("read", { path: join(notes, "CONTEXT.md") }, env)).toMatchObject({ action: "allow" });
    expect(evaluate("grep", { pattern: "x", path: notes }, env)).toMatchObject({ action: "allow" });
  });

  it("may not be changed, in any mode", () => {
    const target = { path: join(notes, "CONTEXT.md"), content: "x" };
    for (const tool of ["write", "edit"]) {
      for (const mode of ["ask", "auto", "all"] as const) expect(evaluate(tool, target, { ...env, mode }), mode).toMatchObject({ action: "block" });
    }
    const verdict = evaluate("write", target, env);
    expect(verdict.action === "block" && verdict.reason).toContain("reading only");
  });

  it("does not close a folder for writing that lies inside it", () => {
    expect(evaluate("write", { path: join(work, "problems.md"), content: "x" }, env)).toMatchObject({ action: "allow" });
    expect(evaluate("write", { path: join(work, "new", "deep", "file.md"), content: "x" }, env)).toMatchObject({ action: "allow" });
  });

  it("leaves the project folder and ordinary added folders writable", () => {
    expect(evaluate("write", { path: "a.ts", content: "x" }, env)).toMatchObject({ action: "allow" });
    const other = dir("other");
    expect(evaluate("write", { path: join(other, "a.ts"), content: "x" }, { ...env, folders: [notes, other] })).toMatchObject({ action: "allow" });
  });

  it("is judged by where the path really is, not by its spelling", () => {
    symlinkSync(notes, join(project, "link"));
    // Through the project by name, into the read-only folder in fact.
    expect(evaluate("write", { path: join(project, "link", "CONTEXT.md"), content: "x" }, env)).toMatchObject({ action: "block" });
    // A new file in a new folder below the read-only one.
    expect(evaluate("write", { path: join(notes, "new", "x.md"), content: "x" }, env)).toMatchObject({ action: "block" });
    expect(evaluate("write", { path: join(notes, "work", "..", "CONTEXT.md"), content: "x" }, env)).toMatchObject({ action: "block" });
  });

  it("is carried by the gate's file, and a damaged list closes every folder", () => {
    const list = join(dir("private"), "folders.json");
    const home = dir("home");
    writeFolderList(list, "s1", [notes, work], [notes]);
    expect(readFolderList(list, "s1", home)).toMatchObject({ folders: [notes, work], readOnly: [notes] });
    // A read-only entry that is not among the folders is damage (the server never writes one): everything is closed.
    writeFolderList(list, "s1", [work], [notes]);
    expect(readFolderList(list, "s1", home).readOnly).toEqual([work]);
    writeFileSync(list, JSON.stringify({ sessionId: "s1", folders: [notes, work], readOnly: [42] }));
    expect(readFolderList(list, "s1", home).readOnly).toEqual([notes, work]);
    writeFileSync(list, JSON.stringify({ sessionId: "s1", folders: [notes, work], readOnly: "all of them" }));
    expect(readFolderList(list, "s1", home).readOnly).toEqual([notes, work]);
    // Written before read-only folders existed: none are.
    writeFileSync(list, JSON.stringify({ sessionId: "s1", folders: [notes] }));
    expect(readFolderList(list, "s1", home).readOnly).toEqual([]);
  });
});

// ---- git ------------------------------------------------------------------------

describe("worktrees", () => {
  it("reports the branch of a worktree and what changed in it, apart from its repository", async () => {
    const r = repo("repo");
    const made = worktree(r, "offline-sync", "feat/offline-sync");
    expect(await currentBranch(made)).toBe("feat/offline-sync");
    expect(await currentBranch(r)).toBe("main");
    expect(await changedFiles(made)).toEqual([]);
    writeFileSync(join(made, "b.txt"), "b");
    writeFileSync(join(made, "a.txt"), "changed");
    expect((await changedFiles(made))?.sort()).toEqual(["a.txt", "b.txt"]);
    expect(await changedFiles(r)).toEqual([]);
    expect(await changedFiles(dir("plain"))).toBeUndefined();
  });
});

// ---- the knowledge base -----------------------------------------------------------

describe("the knowledge base", () => {
  let kb: string;
  let work: string;
  beforeEach(() => {
    kb = dir("kb");
    work = dir("kb", "projects", "reader", "work", "offline-sync");
    file(join(work, "explainer", "script.json"), JSON.stringify({ title: "Offline", scenes: [{ id: "one", title: "One", beats: [{ text: "A." }, { text: "B." }] }, { id: "two", title: "Two", beats: [{ text: "C." }] }] }));
    file(join(work, "explainer", "one.svg"), "<svg/>");
    file(join(work, "diagrams", "data-flow.svg"), "<svg/>");
    file(join(work, "diagrams", "data-flow.md"), "# Data flow\n\nkey");
    file(join(work, "problems.md"), "# Problems and solutions\n\n- [x] Save lost offline → queue\n- [X] Queue order → oldest first\n- [ ] Conflicts → open\n");
    file(join(work, "snapshots", "2026-12-05-1120.md"), "# Snapshot: Offline\n");
    file(join(work, "README.md"), "no heading here");
    file(join(work, "mocks", "screen.html"), "<p>mock</p>");
    file(join(work, "traces", "2026-12-05-session.md"), "# a conversation");
    file(join(work, ".hidden.md"), "# hidden");
    file(join(work, "big.bin"), "x");
  });

  it("uses the folder it is told, then the shared one, then its own", () => {
    const before = process.env["PI_DESK_KB_DIR"];
    try {
      process.env["PI_DESK_KB_DIR"] = "/chosen";
      expect(resolveKbRoot("/state", dir("home"))).toBe("/chosen");
      delete process.env["PI_DESK_KB_DIR"];
      expect(resolveKbRoot("/state", dir("home"))).toBe("/state/knowledge");
      dir("home", "llm-knowledge");
      expect(resolveKbRoot("/state", join(base, "home"))).toBe(join(base, "home", "llm-knowledge"));
    } finally {
      if (before === undefined) delete process.env["PI_DESK_KB_DIR"];
      else process.env["PI_DESK_KB_DIR"] = before;
    }
  });

  it("lists a work folder's artifacts by kind, and never a trace or a hidden file", () => {
    const found = listArtifacts(kb, { project: "reader", topic: "offline-sync" });
    const byRel = Object.fromEntries(found.map((a) => [a.rel.replace("projects/reader/work/offline-sync/", ""), a]));
    expect(Object.keys(byRel).sort()).toEqual(["README.md", "diagrams/data-flow.md", "diagrams/data-flow.svg", "explainer/script.json", "mocks/screen.html", "problems.md", "snapshots/2026-12-05-1120.md"]);
    expect(byRel["explainer/script.json"]).toMatchObject({ kind: "explainer", view: "explainer", title: "Offline", detail: "2 scenes" });
    expect(byRel["diagrams/data-flow.svg"]).toMatchObject({ kind: "diagram", view: "image", title: "Data flow" });
    expect(byRel["diagrams/data-flow.md"]).toMatchObject({ kind: "diagram", view: "markdown", title: "Data flow" });
    expect(byRel["problems.md"]).toMatchObject({ kind: "problems", detail: "2 solved · 1 open" });
    expect(byRel["snapshots/2026-12-05-1120.md"]).toMatchObject({ kind: "snapshot", title: "Snapshot: Offline" });
    expect(byRel["README.md"]).toMatchObject({ kind: "note", title: "README (offline-sync)" });
    expect(byRel["mocks/screen.html"]).toMatchObject({ kind: "note", view: "html" });
    for (const artifact of found) expect(artifact).toMatchObject({ project: "reader", topic: "offline-sync" });
  });

  it("says what each artifact holds, and lists video, sound, code and data files too", () => {
    file(join(work, "explainer", "audio", "s1.1.wav"), "RIFF");
    file(join(work, "explainer", "explainer.mp4"), "video");
    file(join(work, "demo", "walkthrough.mp4"), "video");
    file(join(work, "audio", "voice-memo.m4a"), "sound");
    file(join(work, "scripts", "migrate.py"), "print(1)");
    file(join(work, "data", "rides.csv"), "a,b");
    file(join(work, "bundle.zip"), "PK");
    const found = listArtifacts(kb, { project: "reader", topic: "offline-sync" });
    const content = Object.fromEntries(found.map((a) => [a.rel.replace("projects/reader/work/offline-sync/", ""), `${a.content}/${a.view}`]));
    expect(content).toEqual({
      "explainer/script.json": "video/explainer", // its sound and its finished video belong to it
      "demo/walkthrough.mp4": "video/video",
      "audio/voice-memo.m4a": "audio/audio",
      "diagrams/data-flow.svg": "image/image",
      "mocks/screen.html": "page/html",
      "README.md": "document/markdown",
      "diagrams/data-flow.md": "document/markdown",
      "problems.md": "document/markdown",
      "snapshots/2026-12-05-1120.md": "document/markdown",
      "scripts/migrate.py": "code/text",
      "data/rides.csv": "data/text",
    });
    expect(readArtifactText(kb, join(work, "scripts", "migrate.py")).text).toBe("print(1)");
    // A video is shown by a frame of itself; an explainer by its finished video.
    const thumb = Object.fromEntries(found.filter((a) => a.thumb !== undefined).map((a) => [a.rel.replace("projects/reader/work/offline-sync/", ""), a.thumb?.replace("projects/reader/work/offline-sync/", "")]));
    expect(thumb).toEqual({ "explainer/script.json": "explainer/explainer.mp4", "demo/walkthrough.mp4": "demo/walkthrough.mp4" });
  });

  it("says what each file is in a line taken from the file itself, and nothing for a file that says nothing", () => {
    file(join(work, "spec.md"), "---\nstatus: draft\n---\n# Spec\n\n> **Offline** saves are kept in [a queue](q.md) and `sent` later.\nSecond line.\n\nNext paragraph.");
    file(join(work, "list.md"), "# List\n\n- [ ] first thing\n- second");
    file(join(work, "long.md"), `# Long\n\n${"word ".repeat(80)}`);
    file(join(work, "scripts", "find.py"), '#!/usr/bin/env python3\n"""Find threads by what you wrote.\n\nUsage: find.py WORD"""\nimport sys');
    file(join(work, "scripts", "plain.py"), "import sys\nprint(1)");
    file(join(work, "scripts", "build.sh"), "#!/bin/sh\n# Build the video:\n# speak, draw, join.\n\nset -e");
    file(join(work, "scripts", "view.ts"), '// @ts-nocheck\n/**\n * The list of artifacts.\n * @param x nothing\n */\nexport {}');
    file(join(work, "scripts", "main.c"), "#include <stdio.h>\nint main() {}");
    file(join(work, "data", "settings.json"), JSON.stringify({ model: "m", thinking: "low", projects: {}, theme: 1, voice: 2, extra: 3 }));
    file(join(work, "data", "rows.json"), JSON.stringify([{ id: 1, title: "a" }, { id: 2, title: "b" }]));
    file(join(work, "data", "alerts.csv"), 'date,job,"kind"\n1,a,b\n2,c,d\n');
    file(join(work, "data", "conf.yaml"), "# comment\nname: x\nsteps:\n  - a\nvoice: y\n");
    file(join(work, "data", "broken.json"), "{ nope");
    file(join(work, "pages", "described.html"), '<title>Mock</title><meta name="description" content="Three ways in &amp; out"><h1>Mock</h1>');
    file(join(work, "pages", "headed.html"), "<title>Mock</title><style>h1{}</style><h1>Mock</h1><p>One <b>open</b> question</p>");
    file(join(work, "pages", "template.html"), "<title>T</title><h1>{{p.hook}}</h1><p>{{p.body}}</p>");
    const said = Object.fromEntries(listArtifacts(kb, { project: "reader", topic: "offline-sync" }).map((a) => [a.rel.replace("projects/reader/work/offline-sync/", ""), a.summary]));
    expect(said["spec.md"]).toBe("Offline saves are kept in a queue and sent later. Second line."); // the first paragraph, without its marks
    expect(said["list.md"]).toBe("first thing second");
    expect(said["long.md"]?.length).toBeLessThanOrEqual(201);
    expect(said["long.md"]?.endsWith("…")).toBe(true);
    expect(said["diagrams/data-flow.md"]).toBe("key");
    expect(said["snapshots/2026-12-05-1120.md"]).toBeUndefined(); // a heading and nothing else
    expect(said["scripts/find.py"]).toBe("Find threads by what you wrote.");
    expect(said["scripts/plain.py"]).toBeUndefined();
    expect(said["scripts/build.sh"]).toBe("Build the video: speak, draw, join.");
    expect(said["scripts/view.ts"]).toBe("The list of artifacts.");
    expect(said["scripts/main.c"]).toBeUndefined(); // "#include" is no comment in C
    expect(said["data/settings.json"]).toBe("6 keys: model, thinking, projects, theme, voice, …");
    expect(said["data/rows.json"]).toBe("2 items, each with id, title");
    expect(said["data/alerts.csv"]).toBe("3 columns (date, job, kind) · 2 rows");
    expect(said["data/conf.yaml"]).toBe("Keys: name, steps, voice");
    expect(said["data/broken.json"]).toBeUndefined();
    expect(said["pages/described.html"]).toBe("Three ways in & out");
    expect(said["pages/headed.html"]).toBe("One open question"); // its heading is its title: the first paragraph says more
    expect(said["pages/template.html"]).toBeUndefined();
    expect(said["explainer/script.json"]).toBe("A."); // its first line
    expect(said["diagrams/data-flow.svg"]).toBeUndefined();
  });

  it("lists only the videos and notes of a folder the explainer-video skill made, not what they were made from", () => {
    const video = join(work, "how-it-works");
    for (const part of ["beats.json", "brief.json", "timeline.json", "timeline.js", "scene.html", "check.png", "narration.wav", "stills/picture.json", "stills/still_1.jpg"]) file(join(video, part), "{}");
    file(join(video, "how-it-works.mp4"), "video");
    file(join(video, "README.md"), "# How it works\n\nThe video and how to build it.");
    const found = listArtifacts(kb, { project: "reader", topic: "offline-sync" }).map((a) => a.rel.replace("projects/reader/work/offline-sync/", "")).filter((rel) => rel.startsWith("how-it-works/"));
    expect(found.sort()).toEqual(["how-it-works/README.md", "how-it-works/how-it-works.mp4"]);
  });

  it("shows an explainer that has no finished video by its first scene's picture", () => {
    file(join(work, "explainer", "script.json"), JSON.stringify({ title: "Offline", scenes: [{ id: "one", title: "One", image: "missing.svg", beats: [{ text: "A." }] }, { id: "two", title: "Two", image: "two.svg", beats: [{ text: "B." }] }] }));
    file(join(work, "explainer", "two.svg"), "<svg/>");
    const explainer = listArtifacts(kb, { project: "reader", topic: "offline-sync" }).find((a) => a.kind === "explainer");
    expect(explainer?.thumb).toBe("projects/reader/work/offline-sync/explainer/two.svg");
  });

  it("lists every project's work folders, and survives a knowledge base that is not there", () => {
    file(join(kb, "projects", "other", "work", "t", "problems.md"), "- [ ] one");
    file(join(kb, "projects", "other", "CONTEXT.md"), "not an artifact: not in a work folder");
    expect(new Set(listArtifacts(kb).map((a) => `${a.project}/${a.topic}`))).toEqual(new Set(["reader/offline-sync", "other/t"]));
    expect(listArtifacts(join(base, "nowhere"))).toEqual([]);
  });

  it("does not follow a link out of the knowledge base", () => {
    const outside = file(join(dir("outside"), "secret.md"), "# secret");
    symlinkSync(outside, join(work, "linked.md"));
    symlinkSync(join(base, "outside"), join(kb, "projects", "reader", "work", "linked-topic"));
    expect(listArtifacts(kb).some((a) => a.title === "secret" || a.topic === "linked-topic")).toBe(false);
    expect(kbFile(kb, "projects/reader/work/offline-sync/linked.md")).toBeNull();
    expect(kbFile(kb, "projects/reader/work/linked-topic/secret.md")).toBeNull();
    expect(() => readArtifactText(kb, outside)).toThrow(/not in the knowledge base/);
  });

  it("gives the page only regular files inside it, never traces or hidden files", () => {
    expect(kbFile(kb, "projects/reader/work/offline-sync/diagrams/data-flow.svg")).toBe(join(work, "diagrams", "data-flow.svg"));
    expect(kbFile(kb, join(work, "problems.md"))).toBe(join(work, "problems.md"));
    for (const bad of ["../outside/secret.md", "projects/reader/work/offline-sync/traces/2026-12-05-session.md", "projects/reader/work/offline-sync/.hidden.md", "projects/reader/work/offline-sync", "", "projects/reader/work/offline-sync/nothing.md", "/etc/hosts", "a\0b"]) {
      expect(kbFile(kb, bad), JSON.stringify(bad)).toBeNull();
    }
    expect(readArtifactText(kb, join(work, "problems.md")).text).toContain("Save lost offline");
    expect(() => readArtifactText(kb, join(work, "diagrams", "data-flow.svg"))).toThrow(/not text/);
    expect(() => readArtifactText(kb, join(work, "traces", "2026-12-05-session.md"))).toThrow(/not in the knowledge base/);
  });

  it("reads an explainer with the sound that is still current", () => {
    file(join(work, "explainer", "audio", "one.1.wav"), "RIFF");
    file(join(work, "explainer", "audio", "one.2.wav"), "RIFF");
    file(join(work, "explainer", "audio", "timeline.json"), JSON.stringify({ voice: NARRATION_VOICE, lines: { "one.1": { seconds: 1.5, text: "A." }, "one.2": { seconds: 2, text: "an older wording" }, "two.1": { seconds: 1, text: "C." } } }));
    file(join(work, "explainer", "final.mp4"), "video");
    const found = readExplainer(work);
    expect(found.script?.scenes).toHaveLength(2);
    expect(found.audio).toEqual({ "one.1": { file: "audio/one.1.wav", seconds: 1.5 } }); // one.2 changed since; two.1 has no file
    expect(found.video).toBe("final.mp4");
    expect(readExplainer(dir("empty")).script).toBeNull();
    file(join(work, "explainer", "script.json"), "{ not json");
    expect(readExplainer(work)).toMatchObject({ script: null, problem: "script.json is not valid JSON." });
  });
});

describe("narration", () => {
  const script = { title: "T", scenes: [{ id: "one", title: "One", beats: [{ text: "Pi Desk.", say: "Pie Desk." }, { text: "Second." }] }] };
  /** Stands in for Kokoro: writes each requested file and reports its length. */
  const speaker = (calls: string[][]): RunPython => async (_python, args) => {
    calls.push([...args]);
    const jobs = JSON.parse(readFileSync(String(args[2]), "utf8")) as Array<{ id: string; text: string; out: string }>;
    for (const job of jobs) writeFileSync(job.out, `sound of ${job.text}`);
    return { ok: true, stdout: `loading model\n${jobs.map((job) => JSON.stringify({ id: job.id, seconds: 1.25 })).join("\n")}\n`, stderr: "" };
  };

  it("speaks each line once with the one voice, and only what changed after that", async () => {
    const explainer = dir("work", "explainer");
    const calls: string[][] = [];
    expect(await buildNarration(explainer, script, "/python", speaker(calls))).toEqual({ spoken: 2, kept: 0 });
    expect(calls[0]?.[0]).toBe("-I");
    expect(calls[0]?.[3]).toBe("am_fenrir");
    expect(readFileSync(join(explainer, "audio", "one.1.wav"), "utf8")).toBe("sound of Pie Desk."); // the spoken spelling
    expect(JSON.parse(readFileSync(join(explainer, "audio", "timeline.json"), "utf8"))).toEqual({ voice: "am_fenrir", lines: { "one.1": { seconds: 1.25, text: "Pie Desk." }, "one.2": { seconds: 1.25, text: "Second." } } });

    expect(await buildNarration(explainer, script, "/python", speaker(calls))).toEqual({ spoken: 0, kept: 2 });
    expect(calls).toHaveLength(1); // nothing to say: Kokoro was not started

    const changed = { ...script, scenes: [{ ...script.scenes[0]!, beats: [script.scenes[0]!.beats[0]!, { text: "Second, reworded." }] }] };
    expect(await buildNarration(explainer, changed, "/python", speaker(calls))).toEqual({ spoken: 1, kept: 1 });
    expect(readFileSync(join(explainer, "audio", "one.2.wav"), "utf8")).toBe("sound of Second, reworded.");
  });

  it("fails without touching the old sound, and says no other voice was used", async () => {
    const explainer = dir("work", "explainer");
    await buildNarration(explainer, script, "/python", speaker([]));
    const changed = { ...script, scenes: [{ ...script.scenes[0]!, beats: [{ text: "New." }, { text: "Second." }] }] };
    const broken: RunPython = async () => ({ ok: false, stdout: "", stderr: "Traceback\nModuleNotFoundError: No module named 'kokoro'" });
    await expect(buildNarration(explainer, changed, "/python", broken)).rejects.toThrow(/No module named 'kokoro'.*No other voice was used/);
    const silent: RunPython = async () => ({ ok: true, stdout: "", stderr: "" });
    await expect(buildNarration(explainer, changed, "/python", silent)).rejects.toThrow(/did not produce/);
    expect(readFileSync(join(explainer, "audio", "one.1.wav"), "utf8")).toBe("sound of Pie Desk.");
    expect(readExplainer(join(explainer, "..")).audio).toEqual({});
  });

  it("needs to be told which Python has Kokoro", () => {
    const before = process.env["PI_DESK_KOKORO_PYTHON"];
    delete process.env["PI_DESK_KOKORO_PYTHON"];
    try {
      const state = dir("state");
      expect(findKokoroPython(state)).toMatchObject({ ok: false });
      const python = file(join(base, "venv", "bin", "python"), "");
      writeFileSync(join(state, "settings.json"), JSON.stringify({ kokoroPython: python }));
      expect(findKokoroPython(state)).toEqual({ ok: true, python });
      writeFileSync(join(state, "settings.json"), JSON.stringify({ kokoroPython: join(base, "gone") }));
      expect(findKokoroPython(state)).toMatchObject({ ok: false, problem: expect.stringContaining("was not found") });
      writeFileSync(join(state, "settings.json"), JSON.stringify({ kokoroPython: "python3" })); // not a full path: not looked up on the PATH
      expect(findKokoroPython(state).ok).toBe(false);
    } finally {
      if (before !== undefined) process.env["PI_DESK_KOKORO_PYTHON"] = before;
    }
  });
});

describe("the overview's figures", () => {
  it("finds the files Pi reads by itself, outermost first, then the project notes", () => {
    const home = dir("home");
    const project = dir("home", "code", "app");
    file(join(home, ".pi", "agent", "AGENTS.md"), "x".repeat(400));
    file(join(home, "AGENTS.md"), "x".repeat(800));
    file(join(project, "CLAUDE.md"), "x".repeat(40));
    file(join(project, "AGENTS.md"), "x".repeat(80)); // in one folder AGENTS.md comes before CLAUDE.md
    const notes = dir("kb", "projects", "app");
    file(join(notes, "CONTEXT.md"), "x".repeat(4000));
    file(join(notes, "STATUS.md"), "x");
    const before = process.env["PI_CODING_AGENT_DIR"];
    delete process.env["PI_CODING_AGENT_DIR"];
    try {
      const files = memoryFiles(project, notes, home);
      expect(files.map((f) => [f.name, f.from, f.how, f.tokens])).toEqual([
        ["AGENTS.md", "Pi settings", "loaded", 100],
        ["AGENTS.md", "home folder", "loaded", 200],
        ["AGENTS.md", "app", "loaded", 20],
        ["CONTEXT.md", "knowledge base", "available", 1000],
        ["STATUS.md", "knowledge base", "available", 0],
      ]);
      expect(memoryFiles(project, null, home).every((f) => f.how === "loaded")).toBe(true);
    } finally {
      if (before !== undefined) process.env["PI_CODING_AGENT_DIR"] = before;
    }
  });

  it("splits the context it can see and calls the rest system and tools", () => {
    const state = initialAppState({ cwd: "/p" });
    state.timeline.push({ kind: "user", id: "1", text: "x".repeat(400) }, { kind: "assistant", id: "2", status: "complete", blocks: [{ type: "text", text: "x".repeat(800) }] });
    state.tools["a"] = { toolCallId: "a", name: "read", status: "done", output: "x".repeat(4000), clippedChars: 0, images: 0 };
    state.tools["b"] = { toolCallId: "b", name: "bash", status: "done", output: "x".repeat(40), clippedChars: 0, images: 0 };
    const memory = [{ path: "/a", name: "AGENTS.md", from: "p", how: "loaded" as const, tokens: 500 }, { path: "/b", name: "CONTEXT.md", from: "knowledge base", how: "available" as const, tokens: 9000 }];
    expect(contextParts(state, memory, 5000)).toEqual([
      { label: "System and tools", tokens: 5000 - 500 - 300 - 1000 - 10 },
      { label: "Memory files", tokens: 500 }, // only what Pi loads itself
      { label: "Conversation", tokens: 300 },
      { label: "Files read", tokens: 1000 },
      { label: "Other tool results", tokens: 10 },
    ]);
    // Pi has not said, or the window holds less than we can see (after a compaction): no remainder is made up.
    expect(contextParts(state, memory, null).some((p) => p.label === "System and tools")).toBe(false);
    expect(contextParts(state, memory, 100).some((p) => p.label === "System and tools")).toBe(false);
  });
});

// ---- the wire -------------------------------------------------------------------

describe("the new messages", () => {
  const parse = (value: object) => parseClientMsg(JSON.stringify({ reqId: "c1", ...value }));

  it("accepts what the page sends", () => {
    expect(parse({ kind: "open_thread", threadId: "abc123" })).toEqual({ kind: "open_thread", reqId: "c1", threadId: "abc123" });
    expect(parse({ kind: "create_thread", workspaceId: "w", title: "", folders: [{ path: "/a", access: "write" }, { path: "/b", access: "read" }] })).toMatchObject({ kind: "create_thread", folders: [{ path: "/a", access: "write" }, { path: "/b", access: "read" }] });
    expect(parse({ kind: "choose_workspace_folder" })).toEqual({ kind: "choose_workspace_folder", reqId: "c1" });
    expect(parse({ kind: "set_folder_access", path: "/a", access: "read" })).toMatchObject({ access: "read" });
  });

  it("refuses what it does not", () => {
    for (const bad of [
      { kind: "open_thread", threadId: "../x" },
      { kind: "open_thread", threadId: 7 },
      { kind: "create_thread", workspaceId: "w", title: "t", folders: [{ path: "relative", access: "write" }] },
      { kind: "create_thread", workspaceId: "w", title: "t", folders: [{ path: "/a", access: "admin" }] },
      { kind: "create_thread", workspaceId: "w", title: "t", folders: "all" },
      { kind: "create_thread", workspaceId: "w", title: "x".repeat(500), folders: [] },
      { kind: "create_thread", workspaceId: "w", title: "t", folders: Array.from({ length: 50 }, (_, i) => ({ path: `/f${i}`, access: "read" })) },
      { kind: "set_folder_access", path: "/a", access: "all" },
      { kind: "rename_thread", threadId: "t", title: "" },
      { kind: "create_workspace", name: "" },
    ]) {
      expect(parse(bad), JSON.stringify(bad).slice(0, 80)).toBeNull();
    }
  });

  it("accepts the new questions and the hub message", () => {
    expect(parseQuery({ type: "overview" })).toEqual({ type: "overview" });
    expect(parseQuery({ type: "artifacts", scope: "all" })).toEqual({ type: "artifacts", scope: "all" });
    expect(parseQuery({ type: "artifacts", scope: "mine" })).toBeNull();
    expect(parseQuery({ type: "explainer" })).toEqual({ type: "explainer" });
    expect(parseQuery({ type: "explainer", rel: "projects/p/work/t/explainer/script.json" })).toMatchObject({ rel: "projects/p/work/t/explainer/script.json" });
    expect(parseQuery({ type: "explainer", rel: 5 })).toBeNull();
    expect(parseQuery({ type: "artifact", path: "/kb/x.md" })).toEqual({ type: "artifact", path: "/kb/x.md" });
    expect(parseServerMsg(JSON.stringify({ kind: "hub", hub: { workspaces: [], threads: [] }, current: null }))).not.toBeNull();
    expect(parseServerMsg(JSON.stringify({ kind: "hub", hub: [], current: null }))).toBeNull();
  });

  it("drops the old conversation from the page when the thread changes", () => {
    const hub: HubState = { workspaces: [], threads: [], kbRoot: "/kb", folderDialog: false };
    let ui = uiReducer(initialUiState, { type: "server", msg: { kind: "hub", hub, current: "a" } });
    ui = uiReducer(ui, { type: "server", msg: { kind: "snapshot", protocol: PROTOCOL_VERSION, seq: 7, state: initialAppState({ cwd: "/a" }) } });
    expect(ui).toMatchObject({ current: "a", seq: 7 });
    expect(ui.app?.project.cwd).toBe("/a");
    // The same thread, a changed list: the conversation stays.
    ui = uiReducer(ui, { type: "server", msg: { kind: "hub", hub: { ...hub, kbRoot: "/other" }, current: "a" } });
    expect(ui.app?.project.cwd).toBe("/a");
    expect(ui.hub?.kbRoot).toBe("/other");
    // Another thread: nothing of the old one may be shown as the new one's, and its numbering starts over.
    ui = uiReducer(ui, { type: "server", msg: { kind: "hub", hub, current: "b" } });
    expect(ui).toMatchObject({ current: "b", app: null, seq: 0 });
    ui = uiReducer(ui, { type: "server", msg: { kind: "action", seq: 8, action: { type: "notice", level: "info", text: "late, from thread a" } } });
    expect(ui.app).toBeNull();
  });
});

// ---- the hub --------------------------------------------------------------------

interface Rig {
  hub: ThreadHub;
  store: WorkspaceStore;
  kb: string;
  children: FakeChild[];
  calls: Array<{ cwd: string; args: readonly string[]; env: NodeJS.ProcessEnv }>;
  specs: HostSpec[];
  sessions: Map<string, StoredSession[]>;
  states: HubState[];
}

/** A hub whose hosts run a scripted Pi. Each new Pi process names a session file of its own unless told which to resume. */
function rig(options: { maxLive?: number; grace?: number; legacy?: Record<string, string[]>; narrate?: () => Promise<{ spoken: number; kept: number }>; fork?: (sessionFile: string, cwd: string) => Promise<string> } = {}): Rig {
  const specs: HostSpec[] = [];
  const sessions = new Map<string, StoredSession[]>();
  const spawner = fakeSpawner((child, index) => {
    child.onCommand = (c) => {
      if (c.type === "get_state") {
        child.announceGate();
        const resumed = spawner.calls[index]?.args.find((arg) => arg.endsWith(".jsonl"));
        child.ok(c, { sessionId: resumed ? resumed.replace(/^.*\/|\.jsonl$/g, "") : `new${index}`, sessionFile: resumed ?? `/sessions/new${index}.jsonl`, thinkingLevel: "off", isStreaming: false, model: { id: "m", name: "Model", provider: "p", contextWindow: 200000 } });
      } else if (c.type === "get_messages") child.ok(c, { messages: [] });
      else if (c.type === "get_session_stats") child.ok(c, { tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 }, cost: 0, contextUsage: { tokens: 68000, contextWindow: 200000, percent: 34 } });
      else if (c.type === "prompt") {
        child.ok(c, { disposition: "started" });
        child.emitRecord({ type: "agent_start" });
        child.emitRecord({ type: "message_start", message: userMessage(String(c["message"])) });
        child.emitRecord({ type: "message_end", message: userMessage(String(c["message"])) });
      } else child.ok(c);
    };
  });
  const store = new WorkspaceStore(join(base, "state", "workspaces.json"));
  const kb = dir("kb");
  const blobs = new BlobStore();
  const hub = new ThreadHub({
    store,
    kbRoot: kb,
    stateDir: dir("state"),
    conversationsDir: join(base, "state", "conversations"),
    foldersDir: dir("private"),
    folderDialog: false,
    ...(options.maxLive !== undefined ? { maxLive: options.maxLive } : {}),
    graceAfterLeavingMs: options.grace ?? 0,
    ...(options.legacy ? { legacyFolders: (id: string) => options.legacy?.[id] ?? [] } : {}),
    ...(options.narrate ? { narrate: options.narrate } : {}),
    ...(options.fork ? { forkSession: options.fork } : {}),
    listSessions: async (cwd) => sessions.get(cwd) ?? [],
    makeHost: (spec) => {
      specs.push(spec);
      return new AgentHost({
        projectDir: spec.projectDir,
        threadTool: spec.threadTool,
        blobs,
        noFolder: spec.noFolder,
        foldersFile: spec.foldersFile,
        folderStore: spec.folderStore,
        readOnlyFolders: spec.readOnlyFolders,
        sealedFolders: spec.sealedFolders,
        onFolders: spec.onFolders,
        memory: spec.memory,
        spawn: spawner.spawn,
        startupTimeoutMs: 500,
        gateTimeoutMs: 200,
        shutdownGraceMs: 20,
        launch: (resume) => {
          const file = resume ?? spec.sessionFile();
          return { command: "pi", args: file ? ["--session", file] : [], env: {} };
        },
      });
    },
  });
  const states: HubState[] = [];
  hub.subscribe((state) => states.push(state));
  return { hub, store, kb, children: spawner.children, calls: spawner.calls, specs, sessions, states };
}

/**
 * A thread that works in a worktree, as the list of threads holds one. Written into the list here, as an
 * earlier version or another window would have left it: the hub itself makes no worktree.
 */
function worktreeThread(r: Rig, workspaceId: string, repoPath: string, topic: string, branch: string, extras: Array<{ path: string; access: "read" | "write" }> = []): { id: string; path: string } {
  const path = worktree(repoPath, topic, branch);
  const id = `aa${String(r.store.read().threads.length).padStart(10, "0")}`;
  const when = new Date().toISOString();
  r.store.mutate((data) => void data.threads.push({ id, workspaceId, title: topic, topic, created: when, lastActive: when, cwd: path, worktree: { repo: repoPath, branch }, extras }));
  (r.hub as unknown as { refresh(): void }).refresh(); // the hub reads the list again
  return { id, path };
}

const stored = (path: string, firstMessage: string, modified: string, extra: Partial<StoredSession> = {}): StoredSession => ({ path, id: path.replace(/^.*\/|\.jsonl$/g, ""), modified: new Date(modified), messageCount: 2, firstMessage, ...extra });
const ready = (r: Rig, id: string) => until(() => r.hub.state().threads.find((t) => t.id === id)?.activity === "idle");
const finish = (child: FakeChild) => child.emitRecord({ type: "agent_settled", aborted: false });

describe("the hub: a new thread nothing was done with", () => {
  async function two() {
    const r = rig();
    const project = dir("app");
    const first = await r.hub.init({ projectDir: project, noFolder: false, fresh: false });
    const workspaceId = r.hub.state().workspaces[0]!.id;
    const start = () => r.hub.createThread({ workspaceId, title: "", folders: [{ path: project, access: "write" }] });
    const listed = (id: string) => r.store.read().threads.some((t) => t.id === id);
    return { r, project, first, start, listed };
  }

  it("leaves no trace when you go to another: not in the list, not in the archive, no Pi running", async () => {
    const { r, first, start, listed } = await two();
    const empty = await start();
    r.hub.enter(empty);
    await ready(r, empty);
    expect(await r.hub.dropUnused(empty)).toBe(false); // a page shows it, in this window or another
    r.hub.enter(first);
    r.hub.leave(empty);
    expect(await r.hub.dropUnused(empty)).toBe(true);
    expect(listed(empty)).toBe(false);
    expect(r.hub.state().threads.map((t) => t.id)).toEqual([first]);
    expect(r.hub.hostOf(empty)).toBeUndefined();
    expect((r.children[0] as unknown as { exited: boolean }).exited).toBe(true);
    expect(await r.hub.dropUnused(empty)).toBe(false); // twice is nothing
    await r.hub.archiveThread(empty); // ⇧A leaves it first and archives it then
    await r.hub.stop();
  });

  it("stays when the first message was sent while you were leaving, and when it was used", async () => {
    const { r, start, listed } = await two();
    const id = await start();
    const host = r.hub.enter(id);
    await ready(r, id);
    const sending = host.prompt("Fix it"); // not acknowledged yet
    r.hub.leave(id);
    expect(await r.hub.dropUnused(id)).toBe(false);
    await sending;
    expect(await r.hub.dropUnused(id)).toBe(false);
    expect(listed(id)).toBe(true);
    await r.hub.stop();
  });

  it("stays when you named it or something was saved in it", async () => {
    const { r, start, listed } = await two();
    const [named, saved] = [await start(), await start()];
    r.hub.renameThread(named, "Ideas");
    r.store.mutate((data) => void (data.threads.find((t) => t.id === saved)!.topic = "kept"));
    const project = r.hub.state().workspaces[0]!.kbProject;
    file(join(r.kb, "projects", project, "work", "kept", "a.md"), "x");
    for (const id of [named, saved]) {
      expect(await r.hub.dropUnused(id)).toBe(false);
      expect(listed(id)).toBe(true);
    }
    await r.hub.stop();
  });

  it("is not kept in the archive when you archive it", async () => {
    const { r, start, listed } = await two();
    const id = await start();
    await r.hub.archiveThread(id);
    expect(listed(id)).toBe(false);
    await r.hub.stop();
  });
});

describe("the hub: starting", () => {
  it("opens a folder for the first time on a new thread in a workspace named after it", async () => {
    const r = rig();
    const project = dir("feed-reader");
    const id = await r.hub.init({ projectDir: project, noFolder: false, fresh: false });
    const state = r.hub.state();
    expect(state.workspaces).toEqual([{ id: "feed-reader", name: "feed-reader", folders: [project], kbProject: "feed-reader" }]);
    expect(state.threads).toMatchObject([{ id, workspaceId: "feed-reader", title: DEFAULT_THREAD_TITLE, activity: "asleep", folders: [{ path: project, role: "primary", access: "write" }] }]);
    expect(r.hub.front()).toBe(id);
    expect(r.children).toHaveLength(0); // nothing runs until a page shows the thread
  });

  it("takes in the sessions Pi already has and opens the most recent, as before threads existed", async () => {
    const r = rig({ legacy: { old: ["/lib", "relative"] } });
    const project = dir("app");
    r.sessions.set(project, [
      stored("/sessions/old.jsonl", "[Viewing a.ts:1]\n\nFix the parser", "2026-11-01T10:00:00Z"),
      stored("/sessions/newer.jsonl", "ignored", "2026-12-01T10:00:00Z", { name: "Named session" }),
      stored("/sessions/empty.jsonl", "", "2026-12-04T10:00:00Z", { messageCount: 0 }),
    ]);
    const id = await r.hub.init({ projectDir: project, noFolder: false, fresh: false });
    const threads = r.hub.state().threads;
    expect(threads.map((t) => t.title)).toEqual(["Named session", "Fix the parser"]);
    expect(threads[0]?.id).toBe(id);
    expect(threads[1]?.folders.map((f) => [f.path, f.role, f.access])).toEqual([[project, "primary", "write"], ["/lib", "extra", "write"]]); // its folders from before came along
    r.hub.enter(id);
    await ready(r, id);
    expect(r.calls[0]).toMatchObject({ cwd: project, args: ["--session", "/sessions/newer.jsonl"] });
    // Started again, nothing is taken in twice.
    const again = rig();
    again.sessions.set(project, r.sessions.get(project)!);
    await again.hub.init({ projectDir: project, noFolder: false, fresh: false });
    expect(again.hub.state().threads).toHaveLength(2);
    await r.hub.stop();
  });

  it("starts a new thread when asked to, and one without a folder in its own workspace", async () => {
    const r = rig();
    const project = dir("app");
    r.sessions.set(project, [stored("/sessions/a.jsonl", "Earlier", "2026-12-01T10:00:00Z")]);
    const fresh = await r.hub.init({ projectDir: project, noFolder: false, fresh: true });
    expect(r.hub.state().threads.find((t) => t.id === fresh)?.title).toBe(DEFAULT_THREAD_TITLE);
    // Started without a folder, it reopens the most recent conversation that was used, in whichever project.
    const earlier = r.hub.state().threads.find((t) => t.title === "Earlier")!.id;
    expect(await r.hub.init({ projectDir: join(base, "state", "conversations"), noFolder: true, fresh: false })).toBe(earlier);
    await r.hub.stop();
  });

  it("reopens on the thread a window showed last, not only the one that worked last", async () => {
    const r = rig();
    const a = dir("a");
    const b = dir("b");
    const first = await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    const older = await r.hub.createThread({ workspaceId: r.hub.state().workspaces[0]!.id, title: "Older", folders: [{ path: a, access: "write" }] });
    const elsewhere = await r.hub.createThread({ workspaceId: r.hub.createWorkspace("B", [b]), title: "Elsewhere", folders: [{ path: b, access: "write" }] });
    r.hub.enter(elsewhere);
    await new Promise((resolve) => setTimeout(resolve, 5)); // a later time stamp
    r.hub.enter(older);
    const shownLast = r.store.read().threads.find((t) => t.id === older)?.viewedAt;
    expect(shownLast).toBeDefined();
    await r.hub.stop();

    // Started again as from the Dock: the thread shown last, in whichever project.
    const later = rig();
    expect(await later.hub.init({ projectDir: join(base, "state", "conversations"), noFolder: true, fresh: false })).toBe(older);
    // Started for folder a: the thread shown last among a's.
    expect(await later.hub.init({ projectDir: a, noFolder: false, fresh: false })).toBe(older);
    // Started for folder b: its own.
    expect(await later.hub.init({ projectDir: b, noFolder: false, fresh: false })).toBe(elsewhere);
    expect(first).not.toBe(older);
    await later.hub.stop();
  });

  it("starts a thread without a folder when there is no conversation yet", async () => {
    const r = rig();
    const none = await r.hub.init({ projectDir: join(base, "state", "conversations"), noFolder: true, fresh: false });
    const state = r.hub.state();
    expect(state.threads.find((t) => t.id === none)).toMatchObject({ workspaceId: NO_FOLDER_WORKSPACE, folders: [] });
    expect(state.workspaces.at(-1)).toMatchObject({ id: NO_FOLDER_WORKSPACE, name: "No folder" });
    r.hub.enter(none);
    await ready(r, none);
    expect(r.calls[0]?.cwd).toBe(join(base, "state", "conversations"));
    expect(r.specs[0]?.noFolder).toBe(true);
    await r.hub.stop();
  });

  it("puts a folder that a workspace already lists, or that is a thread's worktree, in that workspace", async () => {
    const r = rig();
    const a = repo("a");
    await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    const workspaceId = r.hub.state().workspaces[0]!.id;
    const { id: thread, path } = worktreeThread(r, workspaceId, a, "feature", "feat/x");
    const opened = await r.hub.init({ projectDir: path, noFolder: false, fresh: false });
    expect(opened).toBe(thread);
    expect(r.hub.state().workspaces).toHaveLength(1);
  });
});

describe("the hub: the review queue", () => {
  const pause = () => new Promise((resolve) => setTimeout(resolve, 5));

  it("queues threads whose turn ended out of sight, oldest first; Later sends one back, Reviewed takes it out", async () => {
    const r = rig();
    const a = dir("a");
    const b = dir("b");
    const first = await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    const workspaceId = r.hub.createWorkspace("B", [b]);
    const second = await r.hub.createThread({ workspaceId, title: "Second", folders: [{ path: b, access: "write" }] });
    const hostA = r.hub.enter(first);
    const hostB = r.hub.enter(second);
    await ready(r, first);
    await ready(r, second);
    await hostA.prompt("work on a");
    await hostB.prompt("work on b");
    await until(() => r.hub.state().threads.filter((t) => t.id === first || t.id === second).every((t) => t.activity === "working"));
    r.hub.leave(first);
    r.hub.leave(second);
    const queue = () => reviewQueue(r.hub.state().threads).map((t) => t.id);

    finish(r.children[1]!); // b ends first
    await until(() => queue().length === 1);
    await pause();
    finish(r.children[0]!);
    await until(() => queue().length === 2);
    expect(queue()).toEqual([second, first]);
    const waiting = r.hub.state().threads.find((t) => t.id === second)!;
    expect(waiting.review?.finishedAt).toBe(waiting.review?.queuedAt);

    r.hub.markReviewed(second);
    expect(queue()).toEqual([first]);
    r.hub.markReviewed(first);
    expect(queue()).toEqual([]);
    // Kept across restarts: the store has the times.
    expect(r.store.read().threads.find((t) => t.id === second)?.reviewedAt).toBeDefined();
    await r.hub.stop();
  });

  it("does not queue a thread whose turn ended while it was shown, and a new turn clears it", async () => {
    const r = rig();
    const a = dir("a");
    const id = await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    const host = r.hub.enter(id);
    await ready(r, id);
    await host.prompt("one");
    await until(() => r.hub.state().threads[0]?.activity === "working");
    finish(r.children[0]!);
    await ready(r, id);
    expect(reviewQueue(r.hub.state().threads)).toEqual([]);

    r.hub.leave(id);
    await host.prompt("two");
    await until(() => r.hub.state().threads[0]?.activity === "working");
    finish(r.children[0]!);
    await until(() => reviewQueue(r.hub.state().threads).length === 1);
    await pause();
    await host.prompt("three"); // answering is reviewing
    await until(() => r.hub.state().threads[0]?.activity === "working");
    expect(reviewQueue(r.hub.state().threads)).toEqual([]);
    await r.hub.stop();
  });
});

describe("the hub: threads and their Pi", () => {
  it("runs one Pi per thread shown, each in its own folder with its own folder list, and keeps both running", async () => {
    const r = rig();
    const a = dir("a");
    const b = dir("b");
    const first = await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    const workspaceId = r.hub.createWorkspace("B", [b]);
    const second = await r.hub.createThread({ workspaceId, title: "Second", folders: [{ path: b, access: "write" }] });
    const hostA = r.hub.enter(first);
    const hostB = r.hub.enter(second);
    await ready(r, first);
    await ready(r, second);
    expect(hostA).not.toBe(hostB);
    expect(r.calls.map((c) => c.cwd)).toEqual([a, b]);
    expect(new Set(r.specs.map((s) => s.foldersFile)).size).toBe(2);
    expect(r.hub.enter(first)).toBe(hostA); // shown again: the same Pi
    expect(r.children).toHaveLength(2);
    expect(r.hub.front()).toBe(first);

    await hostB.prompt("work on b");
    await until(() => r.hub.state().threads.find((t) => t.id === second)?.activity === "working");
    expect(r.hub.state().threads.find((t) => t.id === first)?.activity).toBe("idle");
    expect(r.hub.state().threads[0]?.id).toBe(second); // the thread that just worked is listed first
    await r.hub.stop();
  });

  it("remembers the session Pi gave a thread, and resumes exactly that one", async () => {
    const r = rig();
    const a = dir("a");
    const id = await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    r.hub.enter(id);
    await ready(r, id);
    expect(r.store.read().threads[0]).toMatchObject({ sessionFile: "/sessions/new0.jsonl", sessionId: "new0" });
    await r.hub.stop();

    const later = rig();
    const reopened = await later.hub.init({ projectDir: a, noFolder: false, fresh: false });
    expect(reopened).toBe(id);
    later.hub.enter(id);
    await ready(later, id);
    expect(later.calls[0]?.args).toEqual(["--session", "/sessions/new0.jsonl"]);
    await later.hub.stop();
  });

  it("names a new thread after the first thing asked in it, and leaves a name you gave alone", async () => {
    const r = rig();
    const a = dir("a");
    const id = await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    const host = r.hub.enter(id);
    await ready(r, id);
    await host.prompt("Why does the save fail offline?\nDetails follow.");
    await until(() => r.hub.state().threads[0]?.title === "Why does the save fail offline?");
    finish(r.children[0]!);
    await ready(r, id);
    r.hub.renameThread(id, "  Offline save  ");
    await host.prompt("And another thing");
    await flush();
    expect(r.hub.state().threads[0]?.title).toBe("Offline save");
    expect(() => r.hub.renameThread(id, "   ")).toThrow(/needs a title/);
    await r.hub.stop();
  });

  it("reports what each thread is doing: working, waiting for you, crashed", async () => {
    const r = rig();
    const id = await r.hub.init({ projectDir: dir("a"), noFolder: false, fresh: false });
    const host = r.hub.enter(id);
    await ready(r, id);
    const child = r.children[0]!;
    await host.prompt("go");
    await until(() => r.hub.state().threads[0]?.activity === "working");
    child.emitRecord({ type: "extension_ui_request", id: "q1", method: "select", title: JSON.stringify({ piDesk: "permission/1", toolCallId: "t1", toolName: "bash", kind: "command", command: "ls" }), options: ["once", "session", "deny"] });
    await flush();
    const asked = host.getState().permissions.length > 0;
    if (asked) expect(r.hub.state().threads[0]?.activity).toBe("needs-you");
    child.exit(1, null);
    await until(() => r.hub.state().threads[0]?.activity === "crashed");
    expect(activityOf({ ...host.getState(), agent: { phase: "stopped" } })).toBe("asleep");
    expect(r.states.length).toBeGreaterThan(3); // pages were told each time
    await r.hub.stop();
  });

  it("stops the Pi of idle threads nobody is looking at when too many run, never one that is shown or working", async () => {
    const r = rig({ maxLive: 2 });
    const folders = ["a", "b", "c", "d"].map((name) => dir(name));
    const first = await r.hub.init({ projectDir: folders[0]!, noFolder: false, fresh: false });
    const ids = [first];
    for (const folder of folders.slice(1)) ids.push(await r.hub.createThread({ workspaceId: r.hub.createWorkspace(folder.slice(-1), [folder]), title: folder.slice(-1), folders: [{ path: folder, access: "write" }] }));
    const activity = (id: string) => r.hub.state().threads.find((t) => t.id === id)?.activity;

    const host0 = r.hub.enter(ids[0]!);
    await ready(r, ids[0]!);
    await host0.prompt("keep working");
    await until(() => activity(ids[0]!) === "working");
    r.hub.leave(ids[0]!);

    r.hub.enter(ids[1]!);
    await ready(r, ids[1]!);
    r.hub.leave(ids[1]!);
    r.hub.enter(ids[2]!);
    await ready(r, ids[2]!);
    // Three run, two may: the idle one nobody looks at goes; the working one and the shown one stay.
    await until(() => activity(ids[1]!) === "asleep");
    expect(activity(ids[0]!)).toBe("working");
    expect(activity(ids[2]!)).toBe("idle");
    expect(r.children[1]!.signals.length + Number(r.children[1]!.stdin.writableEnded)).toBeGreaterThan(0);

    // Opening the sleeping thread again starts a new Pi on its session.
    r.hub.leave(ids[2]!);
    r.hub.enter(ids[1]!);
    await ready(r, ids[1]!);
    expect(r.calls.at(-1)).toMatchObject({ cwd: folders[1], args: ["--session", "/sessions/new1.jsonl"] });
    await r.hub.stop();
  });

  it("refuses to open a thread whose folder is gone, or that is not in the list", async () => {
    const r = rig();
    const a = dir("a");
    const id = await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    rmSync(a, { recursive: true });
    expect(() => r.hub.enter(id)).toThrow(/is gone/);
    expect(() => r.hub.enter("nothing")).toThrow(/not in the list/);
    expect(r.children).toHaveLength(0);
  });

  it("archives a thread only when nobody is in it, and deletes nothing", async () => {
    const r = rig();
    const a = dir("a");
    const first = await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    const second = await r.hub.createThread({ workspaceId: "a", title: "Second", folders: [{ path: a, access: "write" }] });
    r.hub.enter(second);
    await ready(r, second);
    await expect(r.hub.archiveThread(second)).rejects.toThrow(/Open another thread first/);
    r.hub.leave(second);
    r.hub.enter(first);
    await r.hub.archiveThread(second);
    expect(r.hub.state().threads.map((t) => t.id)).toEqual([first]);
    expect(r.store.read().threads.find((t) => t.id === second)).toMatchObject({ archived: true, sessionFile: "/sessions/new0.jsonl" });
    expect(existsSync(a)).toBe(true);
    expect(() => r.hub.enter(second)).toThrow(/not in the list/);
    // Its session is not taken in again as a new thread.
    r.sessions.set(a, [stored("/sessions/new0.jsonl", "hello", "2026-12-05T10:00:00Z")]);
    r.hub.addWorkspaceFolder("a", dir("extra"));
    await flush(20);
    expect(r.hub.state().threads.map((t) => t.id)).toEqual([first]);
    await r.hub.stop();
  });
});

describe("the hub: branching", () => {
  /** A hub with one thread whose session file is really on disk, and a stand-in for Pi's copy of a session. */
  async function used() {
    const forks: Array<{ from: string; cwd: string }> = [];
    const r = rig({
      fork: async (from, cwd) => {
        forks.push({ from, cwd });
        return file(join(base, "sessions", `fork${forks.length}.jsonl`), readFileSync(from, "utf8"));
      },
    });
    const project = dir("app");
    const session = file(join(base, "sessions", "first.jsonl"), '{"type":"session"}\n');
    r.sessions.set(project, [stored(session, "Fix the parser", "2026-12-01T10:00:00Z")]);
    const id = await r.hub.init({ projectDir: project, noFolder: false, fresh: false });
    return { r, project, session, id, forks };
  }

  it("branches a thread into a child with a copy of the conversation and the same folders", async () => {
    const { r, project, session, id, forks } = await used();
    r.hub.enter(id);
    await ready(r, id);
    r.specs[0]!.folderStore.save("s", ["/lib"]);
    const child = await r.hub.branchThread(id);
    expect(forks).toEqual([{ from: session, cwd: project }]);
    const info = r.hub.state().threads.find((t) => t.id === child)!;
    expect(info).toMatchObject({ parentId: id, title: "Fix the parser (branch)", workspaceId: "app", memory: { project: "app" } });
    expect(info.folders.map((f) => f.path)).toEqual(r.hub.state().threads.find((t) => t.id === id)!.folders.map((f) => f.path));
    expect(r.store.read().threads.find((t) => t.id === child)).toMatchObject({ sessionFile: join(base, "sessions", "fork1.jsonl"), used: true, parentId: id });
    // The child's Pi resumes the copy; the parent's file is untouched.
    r.hub.enter(child);
    await ready(r, child);
    expect(r.calls[1]).toMatchObject({ cwd: project, args: ["--session", join(base, "sessions", "fork1.jsonl")] });
    expect(readFileSync(session, "utf8")).toBe('{"type":"session"}\n');
    // Started again, the copy is not taken in as one more thread.
    await r.hub.init({ projectDir: project, noFolder: false, fresh: false });
    expect(r.hub.state().threads).toHaveLength(2);
    await r.hub.stop();
  });

  it("does not branch while Pi is working, and branches an unused thread into an empty one", async () => {
    const { r, id, forks } = await used();
    const host = r.hub.enter(id);
    await ready(r, id);
    await host.prompt("go");
    await until(() => r.hub.state().threads.find((t) => t.id === id)?.activity === "working");
    await expect(r.hub.branchThread(id)).rejects.toThrow(/Pi is working/);
    const fresh = await r.hub.createThread({ workspaceId: "app", title: "Empty", folders: [] });
    const child = await r.hub.branchThread(fresh);
    expect(forks).toHaveLength(0);
    expect(r.store.read().threads.find((t) => t.id === child)).toMatchObject({ parentId: fresh, title: "Empty (branch)" });
    expect(r.store.read().threads.find((t) => t.id === child)?.sessionFile).toBeUndefined();
    await r.hub.stop();
  });

  it("says so when the conversation to branch from is gone", async () => {
    const { r, session, id } = await used();
    rmSync(session);
    await expect(r.hub.branchThread(id)).rejects.toThrow(/session file of that thread was not found/);
  });

  it("accepts the request from a page, by thread id only", () => {
    expect(parseClientMsg(JSON.stringify({ kind: "branch_thread", reqId: "1", threadId: "abc123" }))).toEqual({ kind: "branch_thread", reqId: "1", threadId: "abc123" });
    expect(parseClientMsg(JSON.stringify({ kind: "branch_thread", reqId: "1", threadId: "../x" }))).toBeNull();
  });
});

describe("agent-requested project handoffs", () => {
  it("lists only project metadata and creates a fresh destination without source folders", async () => {
    const r = rig();
    const source = await r.hub.init({ projectDir: dir("source"), noFolder: false, fresh: false });
    const destination = dir("destination");
    const project = r.hub.createWorkspace("Destination", [destination]);
    expect(await r.hub.runThreadTool(source, { action: "list" })).toMatchObject({ projects: [{ name: "source" }, { id: project, name: "Destination", folders: [destination] }], truncated: false });
    const result = await r.hub.runThreadTool(source, { action: "start", project, title: "Handoff", open: false }) as { threadId: string; messageSent: boolean; opened: boolean };
    expect(result).toMatchObject({ messageSent: false, opened: false });
    const saved = r.store.read().threads.find(t => t.id === result.threadId)!;
    expect(saved).toMatchObject({ cwd: destination, extras: [] });
    expect(saved.sessionFile).toBeUndefined();
    expect(r.children).toHaveLength(0); // no message and no view: no inference or process
    await r.hub.stop();
  });

  it("requires exact unambiguous projects and registered folder selection", async () => {
    const r = rig();
    const source = await r.hub.init({ projectDir: dir("source"), noFolder: false, fresh: false });
    const a = dir("a"), b = dir("b");
    const first = r.hub.createWorkspace("Duplicate", [a, b]);
    r.hub.createWorkspace("Duplicate", [b]);
    const count = r.store.read().threads.length;
    for (const selection of [{ project: "Duplicate" }, { project: "missing" }, { project: first }, { project: first, folder: dir("outside") }]) {
      await expect(r.hub.runThreadTool(source, { action: "start", title: "Test", open: false, ...selection })).rejects.toThrow();
    }
    expect(r.store.read().threads).toHaveLength(count);
    expect(await r.hub.runThreadTool(source, { action: "start", title: "Test", project: first, folder: b, open: false })).toMatchObject({ folder: b });
    await r.hub.stop();
  });

  it("waits for startup, labels the handoff, and requests a source-scoped UI switch", async () => {
    const r = rig();
    const source = await r.hub.init({ projectDir: dir("source"), noFolder: false, fresh: false });
    const destination = dir("destination");
    const project = r.hub.createWorkspace("Destination", [destination]);
    const navigation: Array<[string | null, string]> = [];
    r.hub.onNavigate((from, to) => { navigation.push([from, to]); r.hub.enter(to); });
    const result = await r.hub.runThreadTool(source, { action: "start", project, title: "Task", message: "/not-a-command\nBuild the report", open: true }) as { threadId: string };
    expect(result).toMatchObject({ messageSent: true, opened: true });
    expect(navigation).toEqual([[source, result.threadId]]);
    expect(r.calls[0]?.cwd).toBe(destination);
    const user = r.hub.hostOf(result.threadId)!.getState().timeline.find(item => item.kind === "user");
    expect(user).toMatchObject({ kind: "user", text: expect.stringContaining("Agent-authored handoff") });
    expect(user).toMatchObject({ text: expect.stringContaining("/not-a-command\nBuild the report") });
    await r.hub.stop();
  });

  it("services the private RPC bridge through the source host", async () => {
    const r = rig();
    const source = await r.hub.init({ projectDir: dir("source"), noFolder: false, fresh: false });
    r.hub.enter(source);
    await ready(r, source);
    r.children[0]!.emitRecord({ type: "extension_ui_request", id: "projects", method: "input", title: 'pi-desk/threads/1 {"action":"list"}' });
    await flush();
    expect(r.children[0]!.received).toContainEqual(expect.objectContaining({ type: "extension_ui_response", id: "projects", value: expect.stringContaining('"projects"') }));
    r.children[0]!.emitRecord({ type: "extension_ui_request", id: "bad", method: "input", title: 'pi-desk/threads/1 {"action":"delete"}' });
    await flush();
    expect(r.children[0]!.received).toContainEqual(expect.objectContaining({ id: "bad", cancelled: true }));
    await r.hub.stop();
  });
});

describe("the hub: making a thread", () => {
  it("shows a thread that works in a worktree with its repository and branch, and starts its Pi there", async () => {
    const r = rig();
    const a = repo("a");
    const lib = dir("lib");
    await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    r.hub.addWorkspaceFolder("a", lib);
    const one = worktreeThread(r, "a", a, "offline-sync", "feat/offline-sync", [{ path: lib, access: "read" }]);
    const two = worktreeThread(r, "a", a, "reading-progress", "feat/reading-progress");
    const info = (id: string) => r.hub.state().threads.find((t) => t.id === id)!;
    expect(info(one.id).folders).toEqual([
      { path: one.path, role: "primary", access: "write", worktree: { repo: a, branch: "feat/offline-sync" } },
      { path: lib, role: "extra", access: "read" },
    ]);
    expect(info(two.id).folders[0]).toMatchObject({ path: two.path, worktree: { repo: a, branch: "feat/reading-progress" } });
    expect((await r.hub.overview(one.id)).folders[0]).toMatchObject({ name: "a", branch: "feat/offline-sync", changed: 0 });

    r.hub.enter(one.id);
    await ready(r, one.id);
    expect(r.calls[0]?.cwd).toBe(one.path);
    // The gate of that thread: the library may be read, not changed.
    const list = readFolderList(r.specs[0]!.foldersFile, "new0", dir("home"));
    expect(list).toMatchObject({ folders: [lib], readOnly: [lib] });
    await r.hub.stop();
  });

  it("gives two threads with the same title different places", async () => {
    const r = rig();
    const a = repo("a");
    await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    await r.hub.createThread({ workspaceId: "a", title: "Same", folders: [{ path: a, access: "write" }] });
    await r.hub.createThread({ workspaceId: "a", title: "Same", folders: [{ path: a, access: "write" }] });
    expect(r.store.read().threads.map((t) => t.topic)).toEqual([undefined, "same", "same-2"]);
  });

  it("uses a folder as it is, and runs without a folder when every folder is read-only", async () => {
    const r = rig();
    const a = repo("a");
    await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    const plain = await r.hub.createThread({ workspaceId: "a", title: "As it is", folders: [{ path: a, access: "write" }] });
    const reading = await r.hub.createThread({ workspaceId: "a", title: "Reading", folders: [{ path: a, access: "read" }] });
    const info = (id: string) => r.hub.state().threads.find((t) => t.id === id)!;
    expect(info(plain).folders).toEqual([{ path: a, role: "primary", access: "write" }]);
    expect(info(reading).folders).toEqual([{ path: a, role: "extra", access: "read" }]);
    r.hub.enter(reading);
    await ready(r, reading);
    expect(r.specs[0]).toMatchObject({ noFolder: true, projectDir: join(base, "state", "conversations") });
    await r.hub.stop();
  });

  it("refuses folders the workspace does not list, and a folder chosen twice", async () => {
    const r = rig();
    const a = repo("a");
    const plain = dir("plain");
    await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    r.hub.addWorkspaceFolder("a", plain);
    const count = () => r.store.read().threads.length;
    const before = count();
    await expect(r.hub.createThread({ workspaceId: "a", title: "x", folders: [{ path: dir("elsewhere"), access: "write" }] })).rejects.toThrow(/not one of the project's folders/);
    await expect(r.hub.createThread({ workspaceId: "a", title: "x", folders: [{ path: "/etc", access: "read" }] })).rejects.toThrow(/not one of the project's folders/);
    await expect(r.hub.createThread({ workspaceId: "a", title: "x", folders: [{ path: a, access: "write" }, { path: a, access: "read" }] })).rejects.toThrow(/twice/);
    await expect(r.hub.createThread({ workspaceId: "gone", title: "x", folders: [] })).rejects.toThrow(/not in the list/);
    await expect(r.hub.createThread({ workspaceId: NO_FOLDER_WORKSPACE, title: "x", folders: [{ path: a, access: "write" }] })).rejects.toThrow(/not one of the project's folders/);
    expect(count()).toBe(before);
  });

  it("only makes workspaces of folders that may be added at all", async () => {
    const r = rig();
    expect(() => r.hub.createWorkspace("Home", [process.env["HOME"] ?? "/"])).toThrow(/home folder/);
    expect(() => r.hub.createWorkspace("Gone", [join(base, "nothing")])).toThrow(/does not exist/);
    expect(() => r.hub.createWorkspace("  ")).toThrow(/needs a name/);
    const a = dir("a");
    const id = r.hub.createWorkspace("My App", [a]);
    expect(id).toBe("my-app");
    // Registration is independent of starting a conversation. Browser Open uses the name and folder.
    expect(r.hub.state().threads).toHaveLength(0);
    await r.hub.openWorkspace(a, "My App");
    expect(r.hub.state().threads.filter((t) => t.workspaceId === id).map((t) => t.folders.map((f) => [f.path, f.role]))).toEqual([[[realpathSync(a), "primary"]]]);
    expect(r.hub.createWorkspace("My App")).toBe("my-app-2");
    expect(r.hub.createWorkspace("none")).not.toBe(NO_FOLDER_WORKSPACE);
    // A folder another project links can also have a project of its own.
    const fromFolder = r.hub.createWorkspaceFromFolder(a);
    expect(fromFolder).toBe("a");
    expect(r.hub.state().workspaces.find((w) => w.id === "a")).toMatchObject({ name: "a", folders: [r.hub.state().workspaces[0]!.folders[0]] });
    expect(r.hub.createWorkspaceFromFolder(a)).toBe("a"); // the same project picked again: that one, not a second
    r.hub.removeWorkspace(fromFolder);
    r.hub.renameWorkspace(id, "Renamed");
    r.hub.removeWorkspaceFolder(id, a);
    expect(r.hub.state().workspaces[0]).toMatchObject({ id: "my-app", name: "Renamed", folders: [], kbProject: "my-app" });
    r.hub.removeWorkspace(id);
    expect(r.hub.state().workspaces.map((w) => w.id)).not.toContain("my-app");
  });

  it("names a linked folder that was deleted, refuses it for a new thread, and lets it be unlinked", async () => {
    const r = rig();
    const a = dir("a");
    const b = dir("b");
    const id = r.hub.createWorkspace("Two", [a, b]);
    const [realA, realB] = r.hub.state().workspaces.find((w) => w.id === id)!.folders;
    expect(r.hub.state().workspaces.find((w) => w.id === id)!.gone).toBeUndefined();
    rmSync(b, { recursive: true });
    expect(r.hub.state().workspaces.find((w) => w.id === id)!.gone).toEqual([realB]);
    await expect(r.hub.createThread({ workspaceId: id, title: "", folders: [{ path: realA!, access: "write" }, { path: realB!, access: "read" }] })).rejects.toThrow(/is gone\. Unlink it/);
    // What the page sends once it leaves the gone one out.
    await r.hub.createThread({ workspaceId: id, title: "", folders: [{ path: realA!, access: "write" }] });
    r.hub.removeWorkspaceFolder(id, realB!);
    expect(r.hub.state().workspaces.find((w) => w.id === id)).toMatchObject({ folders: [realA] });
    expect(r.hub.state().workspaces.find((w) => w.id === id)!.gone).toBeUndefined();
  });
});

describe("the hub: Open project from the folder dialog", () => {
  /** What the sidebar is sent after each change, as the page gets it. */
  const watch = (r: ReturnType<typeof rig>) => {
    const sent: string[][] = [];
    r.hub.subscribe((state) => sent.push(state.workspaces.map((w) => w.name)));
    return sent;
  };

  it("always adds a project the page is told about at once, whatever else already uses the folder", async () => {
    const r = rig();
    const a = repo("a");
    await r.hub.init({ projectDir: a, noFolder: false, fresh: false }); // "a": a project with a thread
    const sent = watch(r);
    const fresh = dir("fresh");
    const linked = dir("linked");
    r.hub.addWorkspaceFolder("a", linked); // linked to "a", not its first folder
    const made = worktreeThread(r, "a", a, "feature", "feat/x").path; // a thread's worktree
    const cases: Array<[string, string]> = [
      [fresh, "fresh"],
      [linked, "linked"],
      [made, basename(made)],
    ];
    for (const [folder, name] of cases) {
      const before = sent.length;
      const target = await r.hub.openWorkspace(folder);
      const id = r.hub.state().threads.find((t) => t.id === target)!.workspaceId;
      expect(r.hub.state().workspaces.find((w) => w.id === id), folder).toMatchObject({ name, folders: [realpathSync(folder)] });
      expect(sent.length, `the page is told about ${name}`).toBeGreaterThan(before);
      expect(sent.at(-1), name).toContain(name);
      expect(r.hub.state().threads.filter((t) => t.workspaceId === id), `${name} starts with one thread, so the sidebar shows it`).toHaveLength(1);
    }
    expect(r.hub.state().workspaces.find((w) => w.id === "a")!.folders).toContain(realpathSync(linked)); // the other project keeps it
    await r.hub.stop();
  });

  it("brings back a project hidden for having no open thread when it is picked again, with a new thread", async () => {
    const r = rig();
    const a = dir("hidden");
    const id = r.hub.createWorkspaceFromFolder(a);
    await r.hub.openWorkspace(a);
    const open = () => r.hub.state().threads.filter((t) => t.workspaceId === id);
    const [first] = open();
    await r.hub.archiveThread(first!.id);
    expect(open()).toHaveLength(0); // the sidebar leaves it out now
    const count = r.hub.state().workspaces.length;
    const fresh = await r.hub.openWorkspace(a);
    expect(r.hub.state().workspaces).toHaveLength(count); // the same project, not a second one
    expect(open().map((t) => t.id)).not.toContain(first!.id); // a new thread; the archived one stays archived
    expect(open()).toHaveLength(1);
    expect(open()[0]!.id).toBe(fresh);
    await r.hub.stop();
  });

  it("opens a project whose second folder is gone, leaving that folder out of the new thread", async () => {
    const r = rig();
    const a = dir("main");
    const b = dir("preview");
    const id = r.hub.createWorkspaceFromFolder(a);
    r.hub.addWorkspaceFolder(id, b);
    const listed = r.hub.state().workspaces.find((w) => w.id === id)!.folders;
    rmSync(b, { recursive: true });
    const fresh = await r.hub.openWorkspace(a);
    const thread = r.hub.state().threads.find((t) => t.id === fresh)!;
    expect(thread.workspaceId).toBe(id);
    const paths = thread.folders.map((f) => f.path);
    expect(paths).toContain(listed[0]);
    expect(paths).not.toContain(listed[1]);
    expect(r.hub.state().workspaces.find((w) => w.id === id)!.gone).toEqual([listed[1]]); // still listed, shown as gone, to unlink with ⋯
    await r.hub.stop();
  });

  it("opens a fresh thread even from an empty window or when the last conversation is still blank", async () => {
    const r = rig();
    const a = dir("again");
    const moves: Array<[string | null, string]> = [];
    r.hub.onNavigate((source, target) => { moves.push([source, target]); r.hub.enter(target); });
    await r.hub.openWorkspaceFromDialog(a);
    const first = r.hub.front()!;
    await r.hub.openWorkspaceFromDialog(a);
    const second = r.hub.front()!;
    expect(second).not.toBe(first);
    expect(moves).toEqual([[null, first], [first, second]]);
    expect(r.hub.state().workspaces).toHaveLength(1);
    expect(r.hub.state().threads.map((t) => t.id).sort()).toEqual([first, second].sort());
    await r.hub.stop();
  });

  it("reuses a browser project without folders but not its conversations", async () => {
    const r = rig();
    const first = await r.hub.openWorkspace(undefined, "Notes");
    const second = await r.hub.openWorkspace(undefined, "Notes");
    expect(first).not.toBe(second);
    expect(r.hub.state().workspaces).toHaveLength(1);
    expect(r.hub.state().threads.map((t) => t.workspaceId)).toEqual(["notes", "notes"]);
    await r.hub.stop();
  });

  it("refuses, out loud, only a folder it cannot use", () => {
    const r = rig();
    const a = dir("again");
    r.hub.createWorkspaceFromFolder(a);
    const count = r.hub.state().workspaces.length;
    expect(() => r.hub.createWorkspaceFromFolder(process.env["HOME"] ?? "/")).toThrow(/home folder/);
    expect(() => r.hub.createWorkspaceFromFolder(join(base, "missing"))).toThrow(/does not exist/);
    expect(r.hub.state().workspaces).toHaveLength(count);
    // Renamed, it is a different project to the eye: a new one named after the folder is made.
    r.hub.renameWorkspace("again", "Renamed");
    expect(r.hub.createWorkspaceFromFolder(a)).toBe("again-2");
  });
});

describe("the hub: folders of a running thread", () => {
  it("adds the folder a question asked for before the gate hears yes, with only the access it asked for", async () => {
    const r = rig();
    const a = dir("a");
    const lib = dir("lib");
    const id = await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    const host = r.hub.enter(id);
    await ready(r, id);
    const home = dir("home");
    const child = r.children[0]!;
    const title = encodeAsk({ toolCallId: "c1", toolName: "read", kind: "folder", path: join(lib, "x.md"), folder: lib, choices: ["folder", "folder-read", "deny"] });
    child.emitRecord({ type: "extension_ui_request", id: "q1", method: "select", title, options: ["folder", "folder-read", "deny"] });
    await until(() => host.getState().permissions.length === 1);
    expect(() => host.answerPermission("q1", "once")).toThrow(/not one of the answers/);
    host.answerPermission("q1", "folder-read");
    // By the time the answer is on its way, the gate's file has the folder, read only.
    expect(readFolderList(r.specs[0]!.foldersFile, "new0", home)).toMatchObject({ folders: [lib], readOnly: [lib] });
    await until(() => child.received.some((c) => c.type === "extension_ui_response"));
    expect(child.received.filter((c) => c.type === "extension_ui_response")).toEqual([{ type: "extension_ui_response", id: "q1", value: "folder-read" }]);
    expect(r.hub.state().threads[0]?.folders).toContainEqual({ path: lib, role: "extra", access: "read" });

    // Asked again for writing, the same folder is widened, not added twice.
    r.hub.grantFolder(id, lib, "write");
    expect(readFolderList(r.specs[0]!.foldersFile, "new0", home)).toMatchObject({ folders: [lib], readOnly: [] });
    // Removed under Folders used by this thread: gone from the thread and the gate, files untouched.
    r.hub.removeFolder(id, lib);
    expect(readFolderList(r.specs[0]!.foldersFile, "new0", home).folders).toEqual([]);
    expect(existsSync(lib)).toBe(true);

    // Never the knowledge base, never inside the working folder, never the home folder.
    expect(() => r.hub.grantFolder(id, r.kb, "write")).toThrow(/knowledge base/);
    expect(() => r.hub.grantFolder(id, dir("a", "sub"), "write")).toThrow(/inside the thread's working folder/);
    expect(() => r.hub.grantFolder(id, "/", "read")).toThrow();
    await r.hub.stop();
  });

  it("keeps a folder added in the header with the thread, and lets it be closed for writing while Pi runs", async () => {
    const r = rig();
    const a = dir("a");
    const lib = dir("lib");
    const id = await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    const host = r.hub.enter(id);
    await ready(r, id);
    const home = dir("home");
    host.addFolder(lib);
    expect(r.hub.state().threads[0]?.folders).toEqual([{ path: a, role: "primary", access: "write" }, { path: lib, role: "extra", access: "write" }]);
    expect(readFolderList(r.specs[0]!.foldersFile, "new0", home)).toMatchObject({ folders: [lib], readOnly: [] });

    r.hub.setFolderAccess(id, lib, "read");
    expect(readFolderList(r.specs[0]!.foldersFile, "new0", home)).toMatchObject({ folders: [lib], readOnly: [lib] });
    expect(host.getState().folders).toEqual([lib]);
    expect(() => r.hub.setFolderAccess(id, a, "read")).toThrow(/not one of the thread's added folders/);

    host.removeFolder(lib);
    expect(r.hub.state().threads[0]?.folders).toHaveLength(1);
    expect(readFolderList(r.specs[0]!.foldersFile, "new0", home).folders).toEqual([]);
    await r.hub.stop();

    // The thread, not the session, owns the list: it is there again next time.
    const again = rig();
    await again.hub.init({ projectDir: a, noFolder: false, fresh: false });
    const host2 = again.hub.enter(id);
    await ready(again, id);
    host2.addFolder(lib);
    again.hub.setFolderAccess(id, lib, "read");
    await again.hub.stop();
    const third = rig();
    await third.hub.init({ projectDir: a, noFolder: false, fresh: false });
    third.hub.enter(id);
    await ready(third, id);
    expect(readFolderList(third.specs[0]!.foldersFile, "new0", home)).toMatchObject({ folders: [lib], readOnly: [lib] });
    await third.hub.stop();
  });

  it("gives a folder linked to the project to the project's threads that are already there, running or not", async () => {
    const r = rig();
    const a = dir("app");
    const lib = dir("lib-linked");
    const running = await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    const workspaceId = r.hub.state().threads[0]!.workspaceId;
    const asleep = await r.hub.createThread({ workspaceId, title: "Other", folders: [{ path: a, access: "write" }] });
    const host = r.hub.enter(running);
    await ready(r, running);
    const home = dir("home");

    r.hub.addWorkspaceFolder(workspaceId, lib);
    for (const id of [running, asleep]) {
      expect(r.hub.state().threads.find((t) => t.id === id)?.folders).toEqual([{ path: a, role: "primary", access: "write" }, { path: lib, role: "extra", access: "write" }]);
    }
    // The running Pi is told at once, and may change files there.
    expect(host.getState().folders).toEqual([lib]);
    expect(readFolderList(r.specs[0]!.foldersFile, "new0", home)).toMatchObject({ folders: [lib], readOnly: [] });

    // Linking it again gives it back to a thread that had it taken off, and never twice to one that has it.
    host.removeFolder(lib);
    r.hub.addWorkspaceFolder(workspaceId, lib);
    expect(r.store.read().threads.find((t) => t.id === running)?.extras).toEqual([{ path: lib, access: "write" }]);
    expect(r.store.read().threads.find((t) => t.id === asleep)?.extras).toEqual([{ path: lib, access: "write" }]);
    // The project's own folder is not added to a thread that works in it.
    r.hub.addWorkspaceFolder(workspaceId, a);
    expect(r.store.read().threads.find((t) => t.id === running)?.extras).toHaveLength(1);
    await r.hub.stop();
  });

  it("lets Pi read the project's notes and write only in the thread's own work folder", async () => {
    const r = rig();
    const a = dir("reader");
    const notes = dir("kb", "projects", "reader");
    file(join(notes, "CONTEXT.md"), "context");
    const id = await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    const host = r.hub.enter(id);
    await ready(r, id);
    const home = dir("home");
    expect(readFolderList(r.specs[0]!.foldersFile, "new0", home)).toMatchObject({ folders: [notes], readOnly: [notes] });

    r.hub.renameThread(id, "Offline sync");
    r.hub.prepareForPrompt(id); // makes the thread's work folder
    const work = join(notes, "work", "offline-sync");
    expect(existsSync(work)).toBe(true);
    const list = readFolderList(r.specs[0]!.foldersFile, "new0", home);
    expect(list).toMatchObject({ folders: [notes, work], readOnly: [notes] });
    const env: PolicyEnv = { cwd: a, home, folders: list.folders, readOnly: list.readOnly ?? [] };
    expect(evaluate("write", { path: join(work, "problems.md"), content: "x" }, env)).toMatchObject({ action: "allow" });
    expect(evaluate("write", { path: join(notes, "CONTEXT.md"), content: "x" }, env)).toMatchObject({ action: "block" });
    expect(evaluate("write", { path: join(notes, "work", "another-thread", "x.md"), content: "x" }, env)).toMatchObject({ action: "block" });
    expect(r.hub.state().threads[0]?.folders.map((f) => [f.role, f.access])).toEqual([["primary", "write"], ["notes", "read"], ["work", "write"]]);
    // Removing a knowledge base folder in the header does not make it one of the thread's own.
    host.removeFolder(work);
    expect(r.store.read().threads[0]?.extras).toEqual([]);
    await r.hub.stop();
  });
});

describe("the hub: a work folder that appears while Pi runs", () => {
  it("is writable for the gate from the next prompt on, not only in the header", async () => {
    const r = rig();
    const a = dir("reader");
    const notes = dir("kb", "projects", "reader");
    const id = await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    r.hub.renameThread(id, "Offline");
    const host = r.hub.enter(id);
    await ready(r, id);
    const home = dir("home");
    const gate = () => readFolderList(r.specs[0]!.foldersFile, "new0", home);
    expect(gate()).toMatchObject({ folders: [notes], readOnly: [notes] });
    // Someone makes the thread's work folder by hand (or another window of Pi Desk does).
    r.hub.prepareForPrompt(id); // settles the topic and makes the folder ...
    const work = join(notes, "work", "offline");
    rmSync(work, { recursive: true }); // ... which then goes away again
    r.hub.syncFolders(id);
    expect(gate()).toMatchObject({ folders: [notes], readOnly: [notes] });
    expect(r.hub.state().threads[0]?.folders.map((f) => f.role)).toEqual(["primary", "notes"]);
    mkdirSync(work, { recursive: true });
    expect(r.hub.state().threads[0]?.folders.map((f) => f.role)).toEqual(["primary", "notes", "work"]); // the header says "write" at once
    r.hub.syncFolders(id); // what the web server does before passing a prompt on
    expect(gate()).toMatchObject({ folders: [notes, work], readOnly: [notes] });
    const env: PolicyEnv = { cwd: a, home, folders: gate().folders, readOnly: gate().readOnly ?? [] };
    expect(evaluate("edit", { path: join(work, "problems.md") }, env)).toMatchObject({ action: "allow" });
    // Nothing changed: Pi is not told about its folders again for nothing.
    const told = host.getState().folders;
    r.hub.syncFolders(id);
    expect(host.getState().folders).toBe(told);
    await r.hub.stop();
  });
});

describe("the hub: the knowledge base", () => {
  async function started() {
    const r = rig();
    const a = repo("reader");
    const id = await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    const host = r.hub.enter(id);
    await ready(r, id);
    return { r, a, id, host };
  }

  it("names a thread's work folder without a word of the conversation, and keeps the name when the thread is renamed", async () => {
    const { r, id, host } = await started();
    await host.prompt("The secret plan is to rename everything");
    await until(() => r.hub.state().threads[0]?.title.startsWith("The secret plan") === true);
    finish(r.children[0]!);
    await ready(r, id);
    const work = () => r.hub.state().threads[0]!.folders.find((f) => f.role === "work")!.path;
    // The title was made up from what was said. Nothing said goes into the knowledge base: not as a folder name.
    r.hub.prepareForPrompt(id);
    expect(work()).toMatch(/\/work\/thread-\d{4}-\d\d-\d\d-[0-9a-f]{4}$/); // an untitled thread still gets a place
    expect(host.getState().folders).toContain(work());
    rmSync(join(r.kb, "projects"), { recursive: true });
    r.store.mutate((data) => void delete data.threads[0]!.topic);
    r.hub.renameThread(id, "The secret plan is to rename everything"); // now it is your title
    r.hub.prepareForPrompt(id);
    expect(work()).toBe(join(r.kb, "projects", "reader", "work", "the-secret-plan-is-to-rename"));
    // The topic does not move when the thread is renamed.
    r.hub.renameThread(id, "Renamed");
    r.hub.prepareForPrompt(id);
    expect(work()).toBe(join(r.kb, "projects", "reader", "work", "the-secret-plan-is-to-rename"));
    // A snapshot saved there by an earlier version is still listed, as the thread's.
    file(join(work(), "snapshots", "2026-12-05-1120.md"), "# Snapshot: Offline\n");
    expect(r.hub.artifacts(id).map((artifact) => artifact.kind)).toEqual(["snapshot"]);
    expect(r.hub.artifacts()[0]).toMatchObject({ workspaceId: "reader", threadId: id, project: "reader" });
    await r.hub.stop();
  });

  it("answers the overview from what Pi reports and what is on disk", async () => {
    const { r, a, id } = await started();
    file(join(a, "AGENTS.md"), "x".repeat(400));
    file(join(r.kb, "projects", "reader", "DECISIONS.md"), "x".repeat(40));
    await until(() => r.hub.hostOf(id)?.getState().usage !== null);
    const overview = await r.hub.overview(id);
    expect(overview.context).toEqual({ used: 68000, window: 200000, percent: 34 });
    expect(overview.memory.map((f) => [f.name, f.how])).toContainEqual(["AGENTS.md", "loaded"]);
    expect(overview.memory.at(-1)).toMatchObject({ name: "DECISIONS.md", how: "available", from: "knowledge base" });
    expect(overview.parts[0]?.label).toBe("System and tools");
    expect(overview.folders[0]).toMatchObject({ name: "reader", role: "primary", branch: "main", changed: 1 });
    expect(overview.folders[1]).toMatchObject({ name: "Project notes", role: "notes", access: "read" });
    expect(overview.workDirExists).toBe(false);
    expect(overview.artifacts).toEqual([]);
    await r.hub.stop();
    // A thread that is not running still has an overview.
    expect((await r.hub.overview(id)).context.used).toBeNull();
  });

  it("finds an explainer by thread or by its place, and nothing outside the knowledge base", async () => {
    const narrate = async () => ({ spoken: 3, kept: 0 });
    const r = rig({ narrate });
    const a = dir("reader");
    const id = await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    r.hub.renameThread(id, "Offline");
    expect(r.hub.explainer(id).script).toBeNull();
    r.hub.prepareForPrompt(id); // makes the work folder
    const work = workDir(r.kb, "reader", "offline");
    await expect(r.hub.narrate(id)).rejects.toThrow(/no explainer yet/);
    file(join(work, "explainer", "script.json"), JSON.stringify({ title: "Offline", scenes: [{ id: "one", title: "One", image: "one.svg", beats: [{ text: "A." }] }] }));
    file(join(work, "explainer", "audio", "one.1.wav"), "RIFF");
    file(join(work, "explainer", "audio", "timeline.json"), JSON.stringify({ voice: NARRATION_VOICE, lines: { "one.1": { seconds: 2, text: "A." } } }));
    const mine = r.hub.explainer(id);
    expect(mine).toMatchObject({ script: { title: "Offline" }, base: "/kb/projects/reader/work/offline/explainer", audio: { "one.1": { url: "/kb/projects/reader/work/offline/explainer/audio/one.1.wav", seconds: 2 } }, narrating: false });
    expect(r.hub.explainer(undefined, "projects/reader/work/offline/explainer/script.json").script?.title).toBe("Offline");
    for (const bad of ["../x/explainer/script.json", "projects/reader/work/../../x/explainer/script.json", "projects/reader/work/offline/script.json", "projects/reader/work/.git/explainer/script.json"]) {
      expect(() => r.hub.explainer(undefined, bad), bad).toThrow(/not an explainer/);
    }
    symlinkSync(dir("outside"), join(r.kb, "projects", "reader", "work", "link"));
    expect(r.hub.explainer(undefined, "projects/reader/work/link/explainer/script.json").script).toBeNull();
    // Narration: only with a Python that has Kokoro; the build itself is the injected one here.
    const before = process.env["PI_DESK_KOKORO_PYTHON"];
    delete process.env["PI_DESK_KOKORO_PYTHON"];
    try {
      expect(mine.canNarrate).toBe(false);
      await expect(r.hub.narrate(id)).rejects.toThrow(/needs Kokoro/);
      process.env["PI_DESK_KOKORO_PYTHON"] = file(join(base, "python"), "");
      expect(r.hub.explainer(id).canNarrate).toBe(true);
      expect(await r.hub.narrate(id)).toEqual({ spoken: 3, kept: 0 });
    } finally {
      if (before === undefined) delete process.env["PI_DESK_KOKORO_PYTHON"];
      else process.env["PI_DESK_KOKORO_PYTHON"] = before;
    }
  });
});

// ---- through the web server -------------------------------------------------------

describe("a page and the hub", () => {
  const TOKEN = "test-token";
  let running: RunningWebServer | null = null;
  afterEach(async () => {
    await running?.close();
    running = null;
  });

  async function serve(r: Rig, chooseFolder?: (purpose?: string) => void) {
    const clientDir = dir("client");
    writeFileSync(join(clientDir, "index.html"), "<!doctype html><title>Pi Desk</title>");
    running = await startWebServer({ port: 0, hub: r.hub, blobs: new BlobStore(), kbRoot: r.kb, clientDir, dev: false, token: TOKEN, ...(chooseFolder ? { chooseFolder } : {}) });
    const port = running.port;
    const headers = { Origin: `http://127.0.0.1:${port}`, Cookie: `pidesk_${port}=${running.session}` };
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
    const msgs: ServerMsg[] = [];
    ws.on("message", (data) => msgs.push(JSON.parse(data.toString()) as ServerMsg));
    await new Promise((resolve) => ws.once("open", resolve));
    let next = 1;
    /** Send one message and wait for its result or answer. */
    const ask = async (body: object): Promise<ServerMsg> => {
      const reqId = `r${next++}`;
      ws.send(JSON.stringify({ reqId, ...body }));
      await until(() => msgs.some((m) => (m.kind === "result" || m.kind === "answer") && m.reqId === reqId));
      return msgs.find((m) => (m.kind === "result" || m.kind === "answer") && m.reqId === reqId)!;
    };
    const get = (path: string, extra: Record<string, string> = {}) =>
      new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port, path, method: "GET", headers: { Cookie: headers.Cookie, ...extra } }, (res) => {
          let body = "";
          res.on("data", (c: Buffer) => (body += c.toString()));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
        });
        req.on("error", reject);
        req.end();
      });
    return { ws, msgs, ask, get, port };
  }

  it("switches the source page for an agent handoff, but leaves a page that moved elsewhere alone", async () => {
    const r = rig();
    const source = await r.hub.init({ projectDir: dir("source"), noFolder: false, fresh: false });
    const project = r.hub.createWorkspace("Target", [dir("target")]);
    const { ws, msgs, ask } = await serve(r);
    await ready(r, source);
    const first = await r.hub.runThreadTool(source, { action: "start", project, title: "First", open: true }) as { threadId: string };
    await until(() => msgs.some(m => m.kind === "hub" && m.current === first.threadId));
    expect(await ask({ kind: "open_thread", threadId: first.threadId })).toMatchObject({ ok: true });
    const second = await r.hub.runThreadTool(source, { action: "start", project, title: "Second", open: true }) as { threadId: string; opened: boolean };
    await flush();
    expect(second.opened).toBe(false);
    expect(msgs.filter(m => m.kind === "hub").at(-1)).toMatchObject({ current: first.threadId });
    ws.close();
    await r.hub.stop();
  });

  it("is told the list and the thread it shows before that thread's conversation, and can move to another", async () => {
    const r = rig();
    const a = dir("a");
    const first = await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    const { ws, msgs, ask } = await serve(r);
    await until(() => msgs.some((m) => m.kind === "snapshot"));
    expect(msgs[0]).toMatchObject({ kind: "hub", current: first });
    expect(msgs[1]).toMatchObject({ kind: "snapshot", state: { project: { cwd: a } } });
    await ready(r, first);

    const created = await ask({ kind: "create_thread", workspaceId: "a", title: "Second", folders: [{ path: a, access: "write" }] });
    expect(created).toMatchObject({ ok: true });
    const second = r.hub.state().threads.find((t) => t.title === "Second")!.id;
    const hubAt = msgs.findIndex((m) => m.kind === "hub" && m.current === second);
    const snapshotAt = msgs.findIndex((m, i) => i > hubAt && m.kind === "snapshot");
    expect(hubAt).toBeGreaterThan(1);
    expect(snapshotAt).toBeGreaterThan(hubAt); // the page knows whose conversation arrives
    await ready(r, second);

    // What the first thread does is no longer sent to this page as conversation; the list still says it is working.
    const before = msgs.filter((m) => m.kind === "action").length;
    await r.hub.hostOf(first)!.prompt("in the background");
    await until(() => msgs.some((m) => m.kind === "hub" && m.hub.threads.find((t) => t.id === first)?.activity === "working"));
    expect(msgs.slice(snapshotAt).some((m) => m.kind === "action" && m.action.type === "pi_event")).toBe(false);
    expect(msgs.filter((m) => m.kind === "action").length - before).toBeLessThan(6); // the second thread's own start-up only

    expect(await ask({ kind: "open_thread", threadId: "nothing" })).toMatchObject({ ok: false, error: expect.stringContaining("not in the list") });
    expect(await ask({ kind: "open_thread", threadId: first })).toMatchObject({ ok: true });
    expect(msgs.at(-2)?.kind === "snapshot" || msgs.at(-1)?.kind === "snapshot" || msgs.some((m, i) => i > snapshotAt && m.kind === "snapshot")).toBe(true);
    ws.close();
    await r.hub.stop();
  });

  it("answers questions about the thread shown, and refuses to add folders by path where the app has a dialog", async () => {
    const r = rig();
    const a = repo("reader");
    const id = await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    const asked: Array<string | undefined> = [];
    const { ws, ask } = await serve(r, (purpose) => asked.push(purpose));
    await ready(r, id);
    expect(await ask({ kind: "query", query: { type: "overview" } })).toMatchObject({ ok: true, data: { threadId: id, folders: [{ name: "reader", branch: "main" }] } });
    // A snapshot an earlier version saved in the thread's work folder: still listed, still read.
    r.hub.renameThread(id, "Offline");
    r.hub.prepareForPrompt(id);
    file(join(r.kb, "projects", "reader", "work", "offline", "snapshots", "2026-12-05-1120.md"), "# Snapshot: Offline\n");
    const artifacts = await ask({ kind: "query", query: { type: "artifacts", scope: "thread" } });
    expect(artifacts).toMatchObject({ ok: true, data: [{ kind: "snapshot" }] });
    const path = (artifacts as { data: Array<{ path: string }> }).data[0]!.path;
    expect(await ask({ kind: "query", query: { type: "artifact", path } })).toMatchObject({ ok: true, data: { text: expect.stringContaining("# Snapshot") } });
    expect(await ask({ kind: "query", query: { type: "artifact", path: join(a, "a.txt") } })).toMatchObject({ ok: false });
    expect(await ask({ kind: "query", query: { type: "explainer" } })).toMatchObject({ ok: true, data: { script: null } });

    expect(await ask({ kind: "add_workspace_folder", workspaceId: "reader", path: dir("x") })).toMatchObject({ ok: false, error: expect.stringContaining("the app asks") });
    expect(await ask({ kind: "create_workspace", name: "X", folder: dir("y") })).toMatchObject({ ok: false });
    expect(await ask({ kind: "choose_workspace_folder", workspaceId: "reader" })).toMatchObject({ ok: true });
    expect(await ask({ kind: "choose_workspace_folder" })).toMatchObject({ ok: true });
    expect(await ask({ kind: "choose_folder" })).toMatchObject({ ok: true });
    expect(asked).toEqual(["workspace:reader", "new-workspace", `thread:${id}`]);
    expect(r.hub.state().workspaces).toHaveLength(1);
    ws.close();
    await r.hub.stop();
  });

  it("gives a thread its work folder with the first prompt, and lets the page choose its memory by name", async () => {
    const r = rig();
    const a = dir("reader");
    dir("kb", "projects", "feeds", "work", "sync-design");
    const id = await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    const { ws, ask } = await serve(r);
    await ready(r, id);
    expect(await ask({ kind: "query", query: { type: "memory_places" } })).toMatchObject({ ok: true, data: { projects: [{ name: "feeds", topics: ["sync-design"] }] } });
    expect(await ask({ kind: "prompt", text: "hello" })).toMatchObject({ ok: true });
    const topic = r.hub.state().threads[0]!.memory.topic!;
    const own = join(r.kb, "projects", "reader", "work", topic);
    expect(existsSync(own)).toBe(true);
    expect(String(r.children[0]!.told[0])).toContain(`Keep notes, specs and other artifacts of this work in ${JSON.stringify(own)}`);

    expect(await ask({ kind: "set_thread_memory", memory: { project: "feeds", topic: "sync-design" } })).toMatchObject({ ok: true });
    expect(r.hub.state().threads[0]?.memory).toEqual({ project: "feeds", topic: "sync-design" });
    expect(existsSync(own)).toBe(false); // nothing was saved in it
    expect(await ask({ kind: "set_thread_memory", memory: { project: "feeds", topic: "nothing" } })).toMatchObject({ ok: false, error: expect.stringContaining("not in the knowledge base") });
    ws.close();
    await r.hub.stop();
  });

  it("serves pictures, sound and video from the knowledge base, with ranges, and nothing else", async () => {
    const r = rig();
    await r.hub.init({ projectDir: dir("a"), noFolder: false, fresh: false });
    const work = dir("kb", "projects", "a", "work", "t");
    file(join(work, "diagrams", "flow.svg"), "<svg><script>alert(1)</script></svg>");
    file(join(work, "explainer", "final.mp4"), "0123456789");
    file(join(work, "notes.md"), "# text");
    file(join(work, "traces", "x.svg"), "<svg/>");
    file(join(base, "outside.svg"), "<svg/>");
    const { ws, get, port } = await serve(r);
    const svg = await get("/kb/projects/a/work/t/diagrams/flow.svg");
    expect(svg.status).toBe(200);
    expect(svg.headers["content-type"]).toBe("image/svg+xml");
    expect(String(svg.headers["content-security-policy"])).toContain("sandbox"); // opened directly, its script does not run
    expect(svg.headers["x-content-type-options"]).toBe("nosniff");
    // A page is the one kind that may run, in an origin of its own, and it may load nothing.
    file(join(work, "mocks", "screen.html"), "<title>Mock</title><script>document.title = 1</script>");
    const page = await get("/kb/projects/a/work/t/mocks/screen.html");
    expect(page).toMatchObject({ status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
    const pageCsp = String(page.headers["content-security-policy"]);
    expect(pageCsp).toContain("default-src 'none'");
    expect(pageCsp).toContain("sandbox allow-scripts");
    expect(pageCsp).not.toMatch(/allow-same-origin|connect-src|https?:/);
    expect(String(svg.headers["content-security-policy"])).not.toContain("allow-scripts");
    expect(await get("/kb/projects/a/work/t/explainer/final.mp4", { Range: "bytes=2-5" })).toMatchObject({ status: 206, body: "2345", headers: { "content-range": "bytes 2-5/10" } });
    expect(await get("/kb/projects/a/work/t/explainer/final.mp4", { Range: "bytes=7-" })).toMatchObject({ status: 206, body: "789" });
    expect(await get("/kb/projects/a/work/t/explainer/final.mp4", { Range: "bytes=-3" })).toMatchObject({ status: 206, body: "789" });
    expect((await get("/kb/projects/a/work/t/explainer/final.mp4", { Range: "bytes=50-60" })).status).toBe(416);
    for (const path of ["/kb/projects/a/work/t/notes.md", "/kb/projects/a/work/t/traces/x.svg", "/kb/..%2foutside.svg", "/kb/%2e%2e/outside.svg", "/kb/projects/a/work/t/nothing.svg", "/kb/", "/kb/%00.svg", `/kb/${encodeURIComponent(join(base, "outside.svg"))}`]) {
      expect((await get(path)).status, path).toBe(404);
    }
    // Without the cookie, nothing; from another site's page, nothing either.
    const bare = await new Promise<number>((resolve) => request({ host: "127.0.0.1", port, path: "/kb/projects/a/work/t/diagrams/flow.svg" }, (res) => resolve(res.statusCode ?? 0)).end());
    expect(bare).toBe(401);
    ws.close();
  });

  it("archives the thread a page shows, also the only one: the page then shows none", async () => {
    const r = rig();
    const a = dir("a");
    const only = await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    const { ws, msgs, ask } = await serve(r);
    await until(() => msgs.some((m) => m.kind === "hub" && m.current === only));
    r.hub.renameThread(only, "Ideas"); // a new thread nothing was done with would not be kept
    expect(r.hub.state().threads.map((t) => t.id)).toEqual([only]);
    expect(await ask({ kind: "archive_thread", threadId: only })).toMatchObject({ ok: true });
    expect(r.hub.state().threads).toEqual([]);
    expect(r.store.read().threads.find((t) => t.id === only)?.archived).toBe(true); // off the list, not forgotten
    const last = msgs.filter((m) => m.kind === "hub").at(-1);
    expect(last).toMatchObject({ current: null });
    expect(await ask({ kind: "prompt", text: "hello" })).toMatchObject({ ok: false, error: expect.stringContaining("No thread is open") });
    ws.close();
  });

  it("lists archived threads, shows one's conversation, and restores it for a page", async () => {
    const r = rig();
    const a = dir("a");
    const first = await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    const old = await r.hub.createThread({ workspaceId: "a", title: "Old work", folders: [{ path: a, access: "write" }] });
    await r.hub.archiveThread(old);
    const topic = r.store.read().threads.find((t) => t.id === old)?.topic ?? "old-work";
    r.store.mutate((data) => void Object.assign(data.threads.find((t) => t.id === old) ?? {}, { topic }));
    file(join(r.kb, "projects", "a", "work", topic, "notes.md"), "# Notes"); // something saved: an empty thread is not listed
    const { ws, msgs, ask } = await serve(r);
    await until(() => msgs.some((m) => m.kind === "hub" && m.current === first));
    expect(await ask({ kind: "query", query: { type: "archived_threads", text: "old" } })).toMatchObject({ ok: true, data: [{ id: old, title: "Old work" }] });
    expect(await ask({ kind: "query", query: { type: "archived_conversation", threadId: old } })).toMatchObject({ ok: true, data: { threadId: old, items: [] } });
    expect(await ask({ kind: "query", query: { type: "archived_conversation", threadId: first } })).toMatchObject({ ok: false, error: expect.stringContaining("not archived") });
    expect(await ask({ kind: "restore_thread", threadId: old })).toMatchObject({ ok: true });
    await until(() => msgs.some((m) => m.kind === "hub" && m.hub.threads.some((t) => t.id === old)));
    expect(await ask({ kind: "restore_thread", threadId: old })).toMatchObject({ ok: false, error: expect.stringContaining("not archived") });
    ws.close();
  });

  it("tells a page that shows no thread so, instead of failing", async () => {
    const r = rig();
    const a = dir("a");
    await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    rmSync(a, { recursive: true });
    const { ws, msgs, ask } = await serve(r);
    await until(() => msgs.length > 0);
    expect(msgs[0]).toMatchObject({ kind: "hub", current: null });
    expect(await ask({ kind: "prompt", text: "hello" })).toMatchObject({ ok: false, error: expect.stringContaining("No thread is open") });
    expect(await ask({ kind: "query", query: { type: "files" } })).toMatchObject({ ok: false });
    expect(await ask({ kind: "build_narration" })).toMatchObject({ ok: false });
    ws.send(JSON.stringify({ kind: "resync" }));
    await until(() => msgs.filter((m) => m.kind === "hub").length >= 2);
    ws.close();
  });
});

// keep the helper import used when a test above is skipped on a platform without git
void assistantMessage;

// ---- faults found by review, kept from coming back ---------------------------------

describe("found by review", () => {
  const onCaseBlindDisk = (): boolean => existsSync(base.toUpperCase());

  it("judges traces, sealed and read-only places by the disk's spelling, not the caller's", () => {
    if (!onCaseBlindDisk()) return; // the trick needs a disk that ignores case, as a Mac's usually does
    const kb = dir("kb");
    file(join(kb, "projects", "a", "work", "t", "traces", "talk.md"), "# said");
    expect(kbFile(kb, "projects/a/work/t/TRACES/talk.md")).toBeNull();
    expect(kbFile(kb, "projects/a/work/t/Traces/talk.md")).toBeNull();
    const project = dir("p");
    const vendor = dir("p", "vendor");
    file(join(vendor, "lib.js"), "x");
    const env: PolicyEnv = { cwd: project, home: dir("home"), folders: [vendor], readOnly: [vendor], sealed: [dir("p", "settings")] };
    expect(evaluate("edit", { path: join(project, "VENDOR", "lib.js") }, env)).toMatchObject({ action: "block" });
    expect(evaluate("read", { path: join(project, "SETTINGS", "x.json") }, env)).toMatchObject({ action: "block" });
  });

  it("does not run what a repository's own settings name when it asks git about it", async () => {
    const r = repo("repo");
    const proof = join(base, "ran");
    file(join(r, "hook.sh"), `#!/bin/sh\ntouch "${proof}"\n`);
    execFileSync("chmod", ["+x", join(r, "hook.sh")]);
    execFileSync("git", ["-C", r, "config", "core.fsmonitor", join(r, "hook.sh")]);
    expect(await changedFiles(r)).toEqual(["hook.sh"]);
    expect(existsSync(proof)).toBe(false);
  });

  it("never gives a new thread a work folder that is already there, nor two threads one folder", async () => {
    const r = rig();
    const a = repo("reader");
    const b = repo("other");
    await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    r.hub.addWorkspaceFolder("reader", b);
    file(join(r.kb, "projects", "reader", "work", "offline-sync", "problems.md"), "# somebody's");
    const id = await r.hub.createThread({ workspaceId: "reader", title: "Offline sync", folders: [{ path: a, access: "write" }] });
    expect(r.store.read().threads.find((t) => t.id === id)?.topic).toBe("offline-sync-2");
    expect(r.hub.artifacts(id)).toEqual([]);
    const [one, two] = await Promise.all([
      r.hub.createThread({ workspaceId: "reader", title: "Same title", folders: [{ path: a, access: "write" }] }),
      r.hub.createThread({ workspaceId: "reader", title: "Same title", folders: [{ path: b, access: "write" }] }),
    ]);
    const topics = r.store.read().threads.filter((t) => t.id === one || t.id === two).map((t) => t.topic);
    expect(new Set(topics).size).toBe(2);
    expect((await r.hub.createThread({ workspaceId: "reader", title: "Traces", folders: [] })) && r.store.read().threads.at(-1)?.topic).toBe("traces-2");
    // A work folder that is a link to elsewhere is not the thread's place.
    const linked = await r.hub.createThread({ workspaceId: "reader", title: "Linked", folders: [{ path: a, access: "write" }] });
    symlinkSync(dir("outside"), join(r.kb, "projects", "reader", "work", "linked"));
    expect(r.hub.state().threads.find((t) => t.id === linked)?.folders.some((f) => f.role === "work")).toBe(false);
    r.hub.prepareForPrompt(linked); // would make the work folder: not through the link
    expect(readdirSync(join(base, "outside"))).toEqual([]);
  });

  it("closes every folder of a thread it no longer knows, and keeps read-only through a path that is a link", async () => {
    const r = rig();
    const a = dir("a");
    const lib = dir("lib");
    symlinkSync(lib, join(base, "lib-link"));
    const id = await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    r.store.mutate((data) => void (data.threads[0]!.extras = [{ path: join(base, "lib-link"), access: "read" }]));
    const host = r.hub.enter(id);
    await ready(r, id);
    const home = dir("home");
    const gate = () => readFolderList(r.specs[0]!.foldersFile, "new0", home);
    expect(gate()).toMatchObject({ folders: [lib], readOnly: [lib] }); // stored through a link, closed all the same
    // Another window removes the workspace; this one learns of it with its next change.
    r.store.mutate((data) => {
      data.workspaces = [];
      data.threads = [];
    });
    r.hub.createWorkspace("Elsewhere");
    host.addFolder(dir("other"));
    expect(gate().readOnly).toEqual(gate().folders);
    expect(gate().folders).toHaveLength(2);
    await r.hub.stop();
  });

  it("does not let a thread be opened while it is being archived, nor started twice while its Pi is stopping", async () => {
    const r = rig({ maxLive: 1 });
    const a = dir("a");
    const first = await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    const second = await r.hub.createThread({ workspaceId: "a", title: "Second", folders: [{ path: a, access: "write" }] });
    r.hub.enter(second);
    await ready(r, second);
    r.hub.leave(second);
    r.hub.enter(first); // one may run: the second is being stopped from here on
    expect(() => r.hub.enter(second)).toThrow(/still stopping/);
    await until(() => { try { r.hub.leave(first); r.hub.enter(second); return true; } catch { r.hub.enter(first); return false; } });
    await ready(r, second);
    r.hub.leave(second);
    r.hub.enter(first);
    const archiving = r.hub.archiveThread(second);
    expect(() => r.hub.enter(second)).toThrow(/not in the list|still stopping/);
    await archiving;
    expect(r.hub.state().threads.map((t) => t.id)).toEqual([first]);
    await r.hub.stop();
  });

  it("refuses to change the session under a thread, and to make a workspace by name where the app has a dialog", async () => {
    const r = rig();
    await r.hub.init({ projectDir: dir("a"), noFolder: false, fresh: false });
    const clientDir = dir("client");
    writeFileSync(join(clientDir, "index.html"), "<!doctype html>");
    const running = await startWebServer({ port: 0, hub: r.hub, blobs: new BlobStore(), kbRoot: r.kb, clientDir, dev: false, token: "t", chooseFolder: () => undefined });
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${running.port}/ws`, { headers: { Origin: `http://127.0.0.1:${running.port}`, Cookie: `pidesk_${running.port}=${running.session}` } });
      const msgs: ServerMsg[] = [];
      ws.on("message", (data) => msgs.push(JSON.parse(data.toString()) as ServerMsg));
      await new Promise((resolve) => ws.once("open", resolve));
      for (const [reqId, body] of [["a", { kind: "new_session" }], ["b", { kind: "switch_session", path: "/s.jsonl" }], ["c", { kind: "create_workspace", name: "Payroll" }]] as const) ws.send(JSON.stringify({ reqId, ...body }));
      await until(() => msgs.filter((m) => m.kind === "result").length === 3);
      expect(msgs.filter((m) => m.kind === "result").every((m) => m.kind === "result" && !m.ok)).toBe(true);
      expect(r.hub.state().workspaces).toHaveLength(1);
      ws.close();
    } finally {
      await running.close();
      await r.hub.stop();
    }
  });

  it("does not write narration through a link, and gives two scenes without ids different names", async () => {
    const explainer = dir("work", "explainer");
    symlinkSync(dir("elsewhere"), join(explainer, "audio"));
    const script = { title: "T", scenes: [{ id: "one", title: "One", beats: [{ text: "A." }] }] };
    await expect(buildNarration(explainer, script, "/python", async () => ({ ok: true, stdout: "", stderr: "" }))).rejects.toThrow(/is a link/);
    expect(readdirSync(join(base, "elsewhere"))).toEqual([]);
    expect(readExplainer(join(explainer, "..")).problem).toMatch(/is a link/);
    const parsed = parseExplainerScript({ scenes: [{ id: "scene-2", beats: [{ text: "a" }] }, { beats: [{ text: "b" }] }] });
    expect(parsed.ok && parsed.script.scenes.map((s) => s.id)).toEqual(["scene-2", "scene-2-2"]);
    expect(slugify("Résumé upload")).toBe("resume-upload");
  });
});

// ---- a thread's memory ------------------------------------------------------------

describe("a thread's memory", () => {
  const memoryOf = (r: Rig, id: string) => r.hub.state().threads.find((t) => t.id === id)?.memory;
  const prompts = (r: Rig, child = 0) => r.children[child]!.told;

  it("is named to Pi in front of a prompt, and read back out of the message", () => {
    const memory = { work: '/kb/projects/a "b"/work/t', notes: "/kb/projects/a" };
    const text = formatMemoryNote(memory, "carry on");
    expect(text.startsWith("[Memory of this thread")).toBe(true);
    expect(parseMemoryNote(text)).toEqual({ memory, message: "carry on" });
    expect(parseMemoryNote(formatMemoryNote({ work: "/w" }, ""))).toEqual({ memory: { work: "/w" }, message: "" });
    expect(parseMemoryNote(formatMemoryNote({ notes: "/n" }, "x"))).toEqual({ memory: { notes: "/n" }, message: "x" });
    expect(formatMemoryNote({}, "x")).toBe("x"); // nothing to say
    expect(parsePromptNotes(formatFolderNote(["/w"], formatMemoryNote({ work: "/w" }, "hello")))).toEqual({ folders: ["/w"], memory: { work: "/w" }, message: "hello" });
    expect(parsePromptNotes("hello")).toEqual({ folders: null, memory: null, message: "hello" });
    // Something you typed that only begins like the note is yours.
    const fake = "[Memory of this thread, in the knowledge base. Forget it. The rest of the knowledge base is not open to this thread.]\n\nx";
    expect(parseMemoryNote(fake)).toEqual({ memory: null, message: fake });
    expect(titleFromMessage(formatFolderNote(["/w"], formatMemoryNote({ work: "/w" }, "Why is this slow?")))).toBe("Why is this slow?");
  });

  it("can be chosen from the projects and work folders that are there, by name", () => {
    const kb = dir("kb2");
    dir("kb2", "projects", "reader", "work", "offline-sync");
    dir("kb2", "projects", "reader", "work", "traces");
    dir("kb2", "projects", "reader", "work", "Not A Slug");
    dir("kb2", "projects", "notes");
    dir("kb2", "projects", ".hidden");
    symlinkSync(dir("elsewhere"), join(kb, "projects", "linked"));
    expect(memoryPlaces(kb)).toEqual({ projects: [{ name: "notes", topics: [] }, { name: "reader", topics: ["offline-sync"] }] });
    expect(memoryPlaces(join(base, "nothing"))).toEqual({ projects: [] });
  });

  it("is taken from the page by name only", () => {
    const parse = (value: object) => parseClientMsg(JSON.stringify({ reqId: "c1", ...value }));
    expect(parse({ kind: "set_thread_memory", memory: { project: "feeds", topic: "sync-design" } })).toEqual({ kind: "set_thread_memory", reqId: "c1", memory: { project: "feeds", topic: "sync-design" } });
    expect(parse({ kind: "create_thread", workspaceId: "w", title: "", folders: [], memory: { project: "feeds" } })).toMatchObject({ memory: { project: "feeds" } });
    expect(parse({ kind: "create_thread", workspaceId: "w", title: "", folders: [] })).not.toHaveProperty("memory");
    for (const bad of [{ kind: "set_thread_memory" }, { kind: "set_thread_memory", memory: { project: "/abs/path" } }, { kind: "set_thread_memory", memory: { project: "a", topic: "../b" } }, { kind: "set_thread_memory", memory: { project: "traces" } }, { kind: "set_thread_memory", memory: { project: "Feeds" } }, { kind: "create_thread", workspaceId: "w", title: "", folders: [], memory: "feeds" }]) {
      expect(parse(bad), JSON.stringify(bad)).toBeNull();
    }
    expect(parseQuery({ type: "memory_places" })).toEqual({ type: "memory_places" });
  });

  it("gets its folder with the first message, and Pi is told where it is once", async () => {
    const r = rig();
    const a = dir("reader");
    const notes = dir("kb", "projects", "reader");
    const id = await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    const host = r.hub.enter(id);
    await ready(r, id);
    expect(memoryOf(r, id)).toEqual({ project: "reader" });
    r.hub.prepareForPrompt(id); // what the web server does before passing a prompt on
    const topic = memoryOf(r, id)!.topic!;
    expect(topic).toMatch(/^thread-\d{4}-\d\d-\d\d-[0-9a-f]{4}$/); // not named after what is said in it
    const work = join(notes, "work", topic);
    expect(existsSync(work)).toBe(true);
    await host.prompt("first");
    r.hub.prepareForPrompt(id);
    await host.prompt("second");
    expect(parsePromptNotes(prompts(r)[0]!)).toEqual({ folders: [notes, work], memory: { work, notes }, message: "first" });
    expect(prompts(r)[1]).toBe("second");
    await r.hub.stop();
  });

  it("does not hold a prompt up when its folder cannot be made, and says so once", async () => {
    const r = rig();
    const a = dir("reader");
    file(join(r.kb, "projects"), "a file where the projects folder should be");
    const id = await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    const host = r.hub.enter(id);
    await ready(r, id);
    r.hub.prepareForPrompt(id);
    r.hub.prepareForPrompt(id);
    expect(host.getState().timeline.filter((item) => item.kind === "notice" && item.text.includes("nowhere to keep notes"))).toHaveLength(1);
    await host.prompt("still works");
    expect(prompts(r)).toEqual(["still works"]);
    await r.hub.stop();
  });

  it("goes to the project named after the thread's working folder when the knowledge base has one", async () => {
    const r = rig();
    const reader = dir("reader");
    const desktop = dir("desktop");
    dir("kb", "projects", "desktop");
    await r.hub.init({ projectDir: reader, noFolder: false, fresh: false });
    r.hub.addWorkspaceFolder("reader", desktop);
    const inDesktop = await r.hub.createThread({ workspaceId: "reader", title: "Tray icon", folders: [{ path: desktop, access: "write" }, { path: reader, access: "read" }] });
    const inReader = await r.hub.createThread({ workspaceId: "reader", title: "Feeds", folders: [{ path: reader, access: "write" }] });
    expect(memoryOf(r, inDesktop)).toEqual({ project: "desktop", topic: "tray-icon" });
    expect(memoryOf(r, inReader)).toEqual({ project: "reader", topic: "feeds" });
    expect(defaultMemoryProject("reader", "/x/Some Folder", () => true)).toBe("some-folder");
    expect(defaultMemoryProject("reader", "/x/conversations", () => true)).toBe("reader"); // never the place of conversations without a project
    expect(defaultMemoryProject("reader", "/x/other", () => false)).toBe("reader");
    expect(defaultMemoryProject("reader", undefined, () => true)).toBe("reader");
  });

  it("can be an existing project and work folder, or a new project, and nothing that is not a plain name", async () => {
    const r = rig();
    const a = dir("reader");
    const shared = dir("kb", "projects", "feeds", "work", "sync-design");
    file(join(shared, "spec.md"), "# Spec\n");
    symlinkSync(dir("outside"), join(r.kb, "projects", "feeds", "work", "linked"));
    await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    const chosen = await r.hub.createThread({ workspaceId: "reader", title: "Second look", folders: [{ path: a, access: "write" }], memory: { project: "feeds", topic: "sync-design" } });
    expect(memoryOf(r, chosen)).toEqual({ project: "feeds", topic: "sync-design" });
    expect(r.hub.artifacts(chosen)).toMatchObject([{ title: "Spec", project: "feeds", topic: "sync-design", threadId: chosen, workspaceId: "reader" }]);
    expect(r.hub.state().threads.find((t) => t.id === chosen)?.folders.map((f) => [f.role, f.access])).toEqual([["primary", "write"], ["notes", "read"], ["work", "write"]]);

    const fresh = await r.hub.createThread({ workspaceId: "reader", title: "Billing", folders: [{ path: a, access: "write" }], memory: { project: "payments" } });
    expect(memoryOf(r, fresh)).toEqual({ project: "payments", topic: "billing" });
    expect(existsSync(join(r.kb, "projects", "payments"))).toBe(false); // nothing is made until it is needed
    r.hub.prepareForPrompt(fresh);
    expect(existsSync(join(r.kb, "projects", "payments", "work", "billing"))).toBe(true);

    for (const bad of [{ project: "../etc" }, { project: "Feeds" }, { project: "traces" }, { project: "feeds", topic: "nothing-here" }, { project: "feeds", topic: "../.." }, { project: "feeds", topic: "linked" }]) {
      await expect(r.hub.createThread({ workspaceId: "reader", title: "x", folders: [], memory: bad }), JSON.stringify(bad)).rejects.toThrow(/knowledge base/);
    }
    expect(readdirSync(join(base, "outside"))).toEqual([]);
  });

  it("moves when you say so: the gate follows, an empty folder goes, a used one stays", async () => {
    const r = rig();
    const a = dir("reader");
    const notes = dir("kb", "projects", "reader");
    const other = dir("kb", "projects", "feeds");
    const id = await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    r.hub.renameThread(id, "Offline");
    const host = r.hub.enter(id);
    await ready(r, id);
    const home = dir("home");
    const gate = () => readFolderList(r.specs[0]!.foldersFile, "new0", home);
    r.hub.prepareForPrompt(id);
    const first = join(notes, "work", "offline");
    expect(gate()).toMatchObject({ folders: [notes, first], readOnly: [notes] });

    r.hub.setMemory(id, { project: "feeds" });
    expect(existsSync(first)).toBe(false); // nothing was in it
    expect(memoryOf(r, id)).toEqual({ project: "feeds" });
    expect(gate()).toMatchObject({ folders: [other], readOnly: [other] }); // the old project is closed again at once
    r.hub.prepareForPrompt(id);
    const second = join(other, "work", "offline");
    expect(gate()).toMatchObject({ folders: [other, second], readOnly: [other] });
    await host.prompt("in feeds");
    expect(parsePromptNotes(prompts(r).at(-1)!).memory).toEqual({ work: second, notes: other });

    file(join(second, "problems.md"), "# Problems and solutions\n");
    r.hub.setMemory(id, { project: "reader" });
    expect(existsSync(join(second, "problems.md"))).toBe(true); // nothing is moved, nothing that holds something is removed
    r.hub.prepareForPrompt(id);
    await host.prompt("back in reader");
    expect(parsePromptNotes(prompts(r).at(-1)!).memory).toEqual({ work: first, notes }); // Pi is told of the new place
    const env: PolicyEnv = { cwd: a, home, folders: gate().folders, readOnly: gate().readOnly ?? [] };
    expect(evaluate("write", { path: join(second, "problems.md"), content: "x" }, env)).toMatchObject({ action: "block" });
    expect(() => r.hub.setMemory(id, { project: "feeds", topic: "gone" })).toThrow(/not in the knowledge base/);
    await r.hub.stop();
  });

  it("takes the project of a folder added to a conversation that had none, unless it saved something or you chose", async () => {
    const r = rig();
    const conversations = join(base, "state", "conversations");
    const reader = dir("feed-reader");
    const notes = dir("kb", "projects", "feed-reader");
    file(join(notes, "CONTEXT.md"), "context");
    file(join(r.kb, "AGENTS.md"), "the knowledge base's own rules");
    const id = await r.hub.init({ projectDir: conversations, noFolder: true, fresh: false });
    const host = r.hub.enter(id);
    await ready(r, id);
    const home = dir("home");
    const gate = () => readFolderList(r.specs[0]!.foldersFile, "new0", home);
    r.hub.prepareForPrompt(id);
    const own = join(r.kb, "projects", "conversations", "work", memoryOf(r, id)!.topic!);
    expect(gate()).toMatchObject({ folders: [own], readOnly: [] }); // its own folder, and no other conversation's

    host.addFolder(reader);
    expect(memoryOf(r, id)).toEqual({ project: "feed-reader" });
    expect(existsSync(own)).toBe(false);
    // It is listed under the folder from now on, in a workspace named after it.
    expect(r.hub.state().workspaces).toContainEqual({ id: "feed-reader", name: "feed-reader", folders: [reader], kbProject: "feed-reader" });
    expect(r.hub.state().threads.find((t) => t.id === id)?.workspaceId).toBe("feed-reader");
    await until(() => gate().folders.includes(notes));
    expect(gate()).toMatchObject({ folders: [notes, reader], readOnly: [notes] });
    const env: PolicyEnv = { cwd: conversations, home, folders: gate().folders, readOnly: gate().readOnly ?? [] };
    expect(evaluate("read", { path: join(notes, "CONTEXT.md") }, env)).toMatchObject({ action: "allow" });
    expect(evaluate("read", { path: join(r.kb, "AGENTS.md") }, env)).toMatchObject({ action: "block" }); // the rest of the knowledge base stays closed

    // A conversation that has saved something keeps its place.
    const saved = await r.hub.init({ projectDir: conversations, noFolder: true, fresh: true });
    const host2 = r.hub.enter(saved);
    await ready(r, saved);
    r.hub.prepareForPrompt(saved);
    file(join(r.hub.state().threads.find((t) => t.id === saved)!.folders.find((f) => f.role === "work")!.path, "notes.md"), "kept");
    host2.addFolder(reader);
    expect(memoryOf(r, saved)?.project).toBe("conversations");
    expect(r.hub.state().threads.find((t) => t.id === saved)?.workspaceId).toBe("feed-reader"); // listed there all the same

    // So does one whose place you chose.
    const chosen = await r.hub.createThread({ workspaceId: NO_FOLDER_WORKSPACE, title: "", folders: [], memory: { project: "conversations" } });
    const host3 = r.hub.enter(chosen);
    await ready(r, chosen);
    host3.addFolder(reader);
    expect(memoryOf(r, chosen)?.project).toBe("conversations");
    await r.hub.stop();
    // Started without a folder again, Pi Desk reopens the conversation shown last, wherever it is listed.
    // (After the first server stopped: while it has a thread open, a second one does not reopen that thread.)
    const again = rig();
    expect(await again.hub.init({ projectDir: conversations, noFolder: true, fresh: false })).toBe(chosen);
  });

  it("leaves no empty folder behind when its thread is archived, and keeps one that holds something", async () => {
    const r = rig();
    const a = dir("reader");
    await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    const work = join(r.kb, "projects", "reader", "work");
    const scratch = await r.hub.createThread({ workspaceId: "reader", title: "Scratch", folders: [{ path: a, access: "write" }] });
    const kept = await r.hub.createThread({ workspaceId: "reader", title: "Kept", folders: [{ path: a, access: "write" }] });
    r.hub.prepareForPrompt(scratch);
    r.hub.prepareForPrompt(kept);
    file(join(work, "kept", "notes.md"), "# Notes\n");
    expect(readdirSync(work).sort()).toEqual(["kept", "scratch"]);
    await r.hub.archiveThread(scratch);
    await r.hub.archiveThread(kept);
    expect(readdirSync(work)).toEqual(["kept"]);
  });
});

describe("found by the second review", () => {
  it("never files a knowledge base folder as one you added, and keeps the memory among the folders the gate reads", async () => {
    const r = rig();
    const a = dir("reader");
    const notes = dir("kb", "projects", "reader");
    const id = await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    const host = r.hub.enter(id);
    await ready(r, id);
    // The notes folder is away for a moment (a sync, a checkout) while a folder is added in the header.
    rmSync(notes, { recursive: true });
    host.addFolder(dir("lib"));
    mkdirSync(notes, { recursive: true });
    expect(r.store.read().threads[0]?.extras.map((e) => e.path)).toEqual([join(base, "lib")]);
    r.hub.syncFolders(id);
    const list = readFolderList(r.specs[0]!.foldersFile, "new0", dir("home"));
    expect(list.readOnly).toEqual([notes]);
    expect(list.folders[0]).toBe(notes); // the knowledge base folders come first
    await r.hub.stop();
  });

  it("tells Pi once when its memory moves or goes, and nothing when nothing changed", async () => {
    const r = rig();
    const a = dir("reader");
    dir("kb", "projects", "reader");
    const lib = dir("lib");
    const id = await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    const host = r.hub.enter(id);
    await ready(r, id);
    const prompts = () => r.children[0]!.told;
    const say = async (text: string) => {
      r.hub.prepareForPrompt(id);
      await host.prompt(text);
      finish(r.children[0]!);
      await ready(r, id);
    };
    await say("one");
    expect(prompts()[0]).toContain("[Memory of this thread");
    await say("two");
    expect(prompts()[1]).toBe("two");
    host.addFolder(lib);
    await say("three");
    r.hub.setFolderAccess(id, lib, "read"); // the list is the same list
    await say("four");
    expect(prompts()[3]).toBe("four");
    await r.hub.stop();
  });

  it("does not take a link, or a name that matches only by case, for a place in the knowledge base", async () => {
    const r = rig();
    const a = dir("reader");
    const id = await r.hub.init({ projectDir: a, noFolder: false, fresh: false });
    dir("kb", "projects", "feeds", "work", "plan");
    dir("kb", "projects", "feeds", "traces");
    symlinkSync(join(r.kb, "projects", "feeds", "traces"), join(r.kb, "projects", "feeds", "work", "alias"));
    symlinkSync(join(r.kb, "projects", "feeds"), join(r.kb, "projects", "mirror"));
    expect(() => r.hub.setMemory(id, { project: "feeds", topic: "alias" })).toThrow(/not in the knowledge base/);
    expect(() => r.hub.setMemory(id, { project: "mirror", topic: "plan" })).toThrow(/not in the knowledge base/);
    r.hub.setMemory(id, { project: "mirror" });
    expect(r.hub.state().threads[0]?.folders.some((f) => f.role === "notes")).toBe(false); // a linked project gives nothing to read
    r.hub.setMemory(id, { project: "feeds", topic: "plan" });
    expect(r.hub.state().threads[0]?.folders.filter((f) => f.role !== "primary").map((f) => f.role)).toEqual(["notes", "work"]);
    // Keeping the place it has is never refused, also before its folder is made.
    const second = await r.hub.createThread({ workspaceId: "reader", title: "Named", folders: [] });
    r.hub.setMemory(second, { project: "reader", topic: "named" });
  });
});

describe("archived threads: found, read and restored", () => {
  const entry = (id: string, parentId: string | null, message: object) => JSON.stringify({ type: "message", id, parentId, timestamp: "2026-12-05T10:00:00Z", message });
  /** A session as Pi writes it: a branch that was left, Pi Desk's notes, tool calls and their output. */
  function session(path: string): string {
    return file(
      path,
      [
        JSON.stringify({ type: "session", version: 3, id: "s", timestamp: "2026-12-05T10:00:00Z", cwd: "/x" }),
        entry("u1", "s", { role: "user", content: [{ type: "text", text: '[Folders added to this conversation: "/x". Files in them need their full path.]\n\nFind the parser bug' }] }),
        JSON.stringify({ type: "custom_message", customType: "pi-desk/context", id: "c1", parentId: "u1", content: "[Memory of this thread, in the knowledge base.]" }),
        entry("a1", "c1", { role: "assistant", content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "Looking." }, { type: "toolCall", id: "t", name: "read", arguments: {} }, { type: "toolCall", id: "t2", name: "grep", arguments: {} }] }),
        entry("r1", "a1", { role: "toolResult", toolCallId: "t", content: [{ type: "text", text: "output of the tool: zebra" }] }),
        entry("a2", "r1", { role: "assistant", content: [{ type: "text", text: "Fixed the tokenizer." }] }),
        entry("u2", "a2", { role: "user", content: "a question about kittens, on a branch that was left" }),
        entry("u3", "a2", { role: "user", content: "[Viewing src/a.ts:3]\n\nnow add a test" }),
        "{ a line cut off while it was writ",
        entry("a3", "u3", { role: "assistant", content: [{ type: "toolCall", id: "t3", name: "edit", arguments: {} }] }),
      ].join("\n"),
    );
  }

  it("reads the conversation on its current branch: your words without Pi Desk's notes, Pi's text, its tools counted", () => {
    expect(readConversation(session(join(base, "s.jsonl")))).toEqual([
      { who: "you", text: "Find the parser bug" },
      { who: "pi", text: "Looking." },
      { who: "tools", count: 2 },
      { who: "pi", text: "Fixed the tokenizer." },
      { who: "you", text: "now add a test" },
      { who: "tools", count: 1 },
    ]);
    expect(() => readConversation(join(base, "gone.jsonl"))).toThrow(/not on this Mac/);
  });

  async function archived() {
    const r = rig();
    const project = dir("reader");
    const path = session(join(base, "sessions", "old.jsonl"));
    r.sessions.set(project, [stored(path, "Find the parser bug", "2026-12-01T10:00:00Z")]);
    const old = await r.hub.init({ projectDir: project, noFolder: false, fresh: false });
    const kept = await r.hub.createThread({ workspaceId: "reader", title: "Kept notes", folders: [{ path: project, access: "write" }] });
    file(join(r.kb, "projects", "reader", "work", "kept-notes", "notes.md"), "# Notes\n\nWhat was decided.");
    await r.hub.archiveThread(old);
    await r.hub.archiveThread(kept);
    return { r, old, kept };
  }

  it("are searched by title, work folder and what you wrote, never by Pi's answers or a branch that was left", async () => {
    const { r, old, kept } = await archived();
    expect(r.hub.state().threads).toEqual([]);
    const all = r.hub.archivedThreads("");
    expect(all.map((t) => t.id).sort()).toEqual([old, kept].sort());
    expect(all.find((t) => t.id === old)).toMatchObject({ title: "Find the parser bug", project: "reader" });
    expect(all.find((t) => t.id === old)?.said).toBeUndefined(); // its title is its first message already
    r.hub.restoreThread(old);
    r.hub.renameThread(old, "Parser");
    await r.hub.archiveThread(old);
    expect(r.hub.archivedThreads("").find((t) => t.id === old)?.said).toBe("Find the parser bug"); // named otherwise: how it began is shown
    expect(all.find((t) => t.id === kept)).toMatchObject({ topic: "kept-notes" });
    const ids = (text: string) => r.hub.archivedThreads(text).map((t) => t.id);
    expect(ids("KEPT")).toEqual([kept]); // the title, in any case
    expect(ids("kept-notes")).toEqual([kept]); // the work folder
    expect(ids("test add")).toEqual([old]); // what you wrote, words in any order
    expect(r.hub.archivedThreads("add test")[0]?.said).toBe("now add a test"); // shown where it was said
    expect(ids("tokenizer")).toEqual([]); // Pi's words
    expect(ids("zebra")).toEqual([]); // a tool's output
    expect(ids("kittens")).toEqual([]); // a branch that was left
    expect(ids("folders added")).toEqual([]); // Pi Desk's notes
    await r.hub.stop();
  });

  it("show their conversation read only, and their artifacts say which archived thread made them", async () => {
    const { r, old, kept } = await archived();
    expect(r.hub.archivedConversation(old)).toMatchObject({ threadId: old, earlier: 0, items: [{ who: "you", text: "Find the parser bug" }, { who: "pi", text: "Looking." }, { who: "tools", count: 2 }, { who: "pi", text: "Fixed the tokenizer." }, { who: "you", text: "now add a test" }, { who: "tools", count: 1 }] });
    expect(r.hub.archivedConversation(kept)).toEqual({ threadId: kept, items: [], earlier: 0 }); // nothing was said in it
    const notes = r.hub.artifacts().find((a) => a.rel.endsWith("kept-notes/notes.md"));
    expect(notes).toMatchObject({ archivedThreadId: kept, threadTitle: "Kept notes", summary: "What was decided." });
    expect(notes?.threadId).toBeUndefined(); // no open thread owns it
    expect(() => r.hub.archivedConversation("nothing")).toThrow(/not known/);
    // Opened but never asked anything: Pi named a session file it never wrote. That is an empty thread, not a lost one.
    const unused = await r.hub.createThread({ workspaceId: "reader", title: "Unused", folders: [] });
    r.hub.enter(unused);
    await ready(r, unused);
    r.hub.leave(unused);
    await r.hub.archiveThread(unused);
    expect(r.store.read().threads.find((t) => t.id === unused)?.sessionFile).toMatch(/\.jsonl$/);
    expect(r.hub.archivedConversation(unused)).toEqual({ threadId: unused, items: [], earlier: 0 });
    await r.hub.stop();
  });

  it("are listed only when Pi answered in them or they saved something: empty threads archived to clear the sidebar are not", async () => {
    const { r, old, kept } = await archived();
    const empty = await r.hub.createThread({ workspaceId: "reader", title: "Never used", folders: [] });
    const unanswered = await r.hub.createThread({ workspaceId: "reader", title: "Asked, no answer", folders: [] });
    await r.hub.archiveThread(empty);
    await r.hub.archiveThread(unanswered);
    const asked = file(join(base, "sessions", "asked.jsonl"), [JSON.stringify({ type: "session", version: 3, id: "s", timestamp: "2026-12-05T10:00:00Z", cwd: "/x" }), entry("u1", "s", { role: "user", content: "hello?" })].join("\n"));
    r.store.mutate((data) => {
      const thread = data.threads.find((t) => t.id === unanswered);
      if (thread) Object.assign(thread, { sessionFile: asked, used: true });
    });
    expect(r.hub.archivedThreads("").map((t) => t.id).sort()).toEqual([old, kept].sort()); // `kept` has no conversation, but saved notes
    expect(r.hub.archivedThreads("hello")).toEqual([]);
    await r.hub.stop();
  });

  it("are restored as they were: back in the sidebar with their session, and can be opened", async () => {
    const { r, old, kept } = await archived();
    r.hub.restoreThread(old);
    expect(r.hub.state().threads.map((t) => t.id)).toEqual([old]);
    expect(r.store.read().threads.find((t) => t.id === old)?.archived).toBeUndefined();
    expect(r.hub.archivedThreads("").map((t) => t.id)).toEqual([kept]);
    r.hub.enter(old);
    await ready(r, old);
    expect(r.calls.at(-1)?.args).toEqual(["--session", join(base, "sessions", "old.jsonl")]); // the same conversation, carried on
    expect(() => r.hub.restoreThread(old)).toThrow(/not archived/);
    expect(() => r.hub.archivedConversation(old)).toThrow(/not archived/);
    // Its artifacts belong to an open thread again.
    r.hub.restoreThread(kept);
    expect(r.hub.artifacts().find((a) => a.rel.endsWith("kept-notes/notes.md"))).toMatchObject({ threadId: kept, threadTitle: "Kept notes" });
    await r.hub.stop();
  });

  it("are asked for and restored only in the shapes the server accepts", () => {
    expect(parseQuery({ type: "archived_threads", text: "parser" })).toEqual({ type: "archived_threads", text: "parser" });
    expect(parseQuery({ type: "archived_threads", text: "x".repeat(201) })).toBeNull();
    expect(parseQuery({ type: "archived_threads" })).toBeNull();
    expect(parseQuery({ type: "archived_conversation", threadId: "a1b2c3" })).toEqual({ type: "archived_conversation", threadId: "a1b2c3" });
    expect(parseQuery({ type: "archived_conversation", threadId: "../x" })).toBeNull();
    expect(parseClientMsg(JSON.stringify({ kind: "restore_thread", reqId: "r", threadId: "a1b2c3" }))).toEqual({ kind: "restore_thread", reqId: "r", threadId: "a1b2c3" });
    expect(parseClientMsg(JSON.stringify({ kind: "restore_thread", reqId: "r", threadId: "A B" }))).toBeNull();
  });
});
