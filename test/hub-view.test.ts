import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Connection } from "../src/client/net/connection.ts";
import { ArtifactDock } from "../src/client/view/ArtifactDock.tsx";
import { ArchivedRow, ArtifactRow } from "../src/client/view/Library.tsx";
import { freshArtifacts, leadVideo, rememberOpened, spaceGoesToVideo, libraryCounts, libraryItems, libraryNote, madeIn, projectCounts, savedCounts, stepChoice, nextSidebarThread, numberedThreads, sidebarGroups, threadWhere, visibleThreads } from "../src/client/view-model/hub.ts";
import { artifactContentOf, artifactsByContent } from "../src/shared/hub.ts";
import type { ArtifactInfo, HubState, ThreadInfo } from "../src/shared/hub.ts";

const artifact = (rel: string, modified: string): ArtifactInfo => ({ path: `/kb/${rel}`, rel, kind: "diagram", content: "image", title: rel, modified, project: "p", topic: "t", view: "image" });
const thread = (id: string, workspaceId: string, extra: Partial<ThreadInfo> = {}): ThreadInfo => ({ id, workspaceId, title: `Thread ${id}`, created: "2026-01-01T00:00:00Z", lastActive: "2026-01-01T00:00:00Z", folders: [], memory: { project: workspaceId }, activity: "asleep", ...extra });
const hub = (threads: ThreadInfo[]): HubState => ({ workspaces: [{ id: "a", name: "A", folders: ["/a"], kbProject: "a" }, { id: "b", name: "B", folders: [], kbProject: "b" }], threads, kbRoot: "/kb", folderDialog: false });

describe("artifacts by content type", () => {
  it("puts them under their types in a fixed order, the most recently changed first, and leaves empty types out", () => {
    const of = (rel: string, content: ArtifactInfo["content"], modified: string): ArtifactInfo => ({ ...artifact(rel, modified), content });
    const list = [of("notes.md", "document", "5"), of("run.py", "code", "4"), of("old.mp4", "video", "1"), of("flow.svg", "image", "3"), of("new.mp4", "video", "2"), of("rows.csv", "data", "6")];
    expect(artifactsByContent(list).map((group) => [group.content, group.artifacts.map((a) => a.rel)])).toEqual([
      ["video", ["new.mp4", "old.mp4"]],
      ["image", ["flow.svg"]],
      ["document", ["notes.md"]],
      ["code", ["run.py"]],
      ["data", ["rows.csv"]],
    ]);
    expect(libraryCounts(list).contents).toEqual([{ content: "video", count: 2 }, { content: "image", count: 1 }, { content: "document", count: 1 }, { content: "code", count: 1 }, { content: "data", count: 1 }]);
    expect(artifactContentOf(".PY")).toBe("code");
    expect(artifactContentOf(".zip")).toBeUndefined();
  });
});

describe("the library's list", () => {
  const of = (rel: string, content: ArtifactInfo["content"], modified: string, extra: Partial<ArtifactInfo> = {}): ArtifactInfo => ({ ...artifact(rel, modified), content, ...extra });
  const list = [
    of("p/work/t/specs/brief.md", "document", "2", { title: "Brief", summary: "Archived threads: find and restore", threadTitle: "Search old threads" }),
    of("p/work/u/run.py", "code", "3", { title: "run.py", summary: "Render the stills", project: "q", topic: "u" }),
    of("p/work/t/flow.svg", "image", "1", { title: "Flow", threadTitle: "Search old threads", archivedThreadId: "abc" }),
  ];

  it("lists the newest first, filtered by type and project", () => {
    expect(libraryItems(list, { project: null, content: null, text: "" }).map((a) => a.title)).toEqual(["run.py", "Brief", "Flow"]);
    expect(libraryItems(list, { project: null, content: "image", text: "" }).map((a) => a.title)).toEqual(["Flow"]);
    expect(libraryItems(list, { project: "q", content: null, text: "" }).map((a) => a.title)).toEqual(["run.py"]);
  });

  it("finds the words in everything a row shows: the line on what it is, the thread that made it, the file's name", () => {
    const find = (text: string) => libraryItems(list, { project: null, content: null, text }).map((a) => a.title);
    expect(find("restore archived")).toEqual(["Brief"]); // its summary, words in any order
    expect(find("old threads")).toEqual(["Brief", "Flow"]); // the thread's title
    expect(find("brief.md")).toEqual(["Brief"]); // the file name
    expect(find("stills")).toEqual(["run.py"]);
    expect(find("nowhere")).toEqual([]);
  });

  it("says which thread made an entry, else its work folder, and counts what each folder holds", () => {
    expect(list.map(madeIn)).toEqual(["Search old threads", "u", "Search old threads"]);
    expect(savedCounts(list)).toEqual(new Map([["p/t", 2], ["q/u", 1]]));
    expect(projectCounts([{ project: "b" }, { project: "a" }, { project: "b" }])).toEqual([{ project: "b", count: 2 }, { project: "a", count: 1 }]);
  });

  it("says on each row what the entry is, which thread made it, and its file", () => {
    const now = Date.parse("2026-12-16T12:00:00Z");
    const row = renderToStaticMarkup(createElement(ArtifactRow, { artifact: of("p/work/t/specs/brief.md", "document", "2026-12-16T11:00:00Z", { title: "Brief", summary: "Archived threads: find and restore", threadTitle: "Search old threads", archivedThreadId: "abc" }), chosen: true, now, onChoose: () => undefined }));
    expect(row).toContain('aria-selected="true"');
    for (const part of ["Brief", "Archived threads: find and restore", "Search old threads", "(archived)", "brief.md", "1 h ago"]) expect(row).toContain(part);
    const thread = renderToStaticMarkup(createElement(ArchivedRow, { thread: { id: "abc", title: "Search old threads", workspaceId: "a", lastActive: "2026-12-16T11:00:00Z", project: "p", said: "is it possible to search" }, chosen: false, saved: 2, workspace: "pi-desk", now, onChoose: () => undefined }));
    for (const part of ["Search old threads", "you: is it possible to search", "pi-desk", "saved 2 files"]) expect(thread).toContain(part);
  });

  it("says why the list is empty, and does not say it is still looking once the question failed", () => {
    const base = { archived: true, searched: null, project: null, artifacts: null, listed: 0, openOnly: true, failed: false };
    expect(libraryNote(base)).toBe("Looking for archived threads…");
    expect(libraryNote({ ...base, failed: true })).toBe(""); // the error says it; "looking" would contradict it
    expect(libraryNote({ ...base, searched: "parser" })).toMatch(/No archived thread has all these words/);
    expect(libraryNote({ ...base, searched: "" })).toBe("No thread is archived.");
    expect(libraryNote({ ...base, searched: "", project: "p" })).toBe("No archived thread in this project.");
    expect(libraryNote({ ...base, archived: false })).toBe("Reading the knowledge base…");
    expect(libraryNote({ ...base, archived: false, failed: true })).toBe("");
    expect(libraryNote({ ...base, archived: false, artifacts: 3, listed: 3 })).toBe("Nothing matches these filters.");
    expect(libraryNote({ ...base, archived: false, artifacts: 3 })).toMatch(/Untick Open threads only/);
  });

  it("moves the choice with the arrow keys, stopping at the ends", () => {
    const keys = ["a", "b", "c"];
    expect(stepChoice(keys, null, 1)).toBe("a");
    expect(stepChoice(keys, "a", 1)).toBe("b");
    expect(stepChoice(keys, "c", 1)).toBe("c");
    expect(stepChoice(keys, "a", -1)).toBe("a");
    expect(stepChoice(keys, "gone", -1)).toBe("a");
    expect(stepChoice([], "a", 1)).toBeNull();
  });
});

describe("the artifacts panel: the lead video", () => {
  const video = (rel: string, modified: string, kind: ArtifactInfo["kind"] = "note"): ArtifactInfo => ({ ...artifact(rel, modified), kind, content: "video", view: kind === "explainer" ? "explainer" : "video" });
  it("is the video saved last, explainer or not, and there is none without a video", () => {
    expect(leadVideo([artifact("flow.svg", "9")])).toBeUndefined();
    expect(leadVideo([])).toBeUndefined();
    // No explainer: the plain video leads.
    expect(leadVideo([artifact("flow.svg", "9"), video("demo.mp4", "2")])?.rel).toBe("demo.mp4");
    // Both: whichever is newer, in either order.
    const explainer = video("explainer/script.json", "3", "explainer");
    expect(leadVideo([explainer, video("demo.mp4", "2")])?.rel).toBe("explainer/script.json");
    expect(leadVideo([video("demo.mp4", "4"), explainer])?.rel).toBe("demo.mp4");
    expect(leadVideo([explainer, video("demo.mp4", "4")])?.rel).toBe("demo.mp4");
  });
});

describe("the artifacts panel: what counts as new", () => {
  it("is nothing on the first look, then whatever was added or written again", () => {
    const before = [artifact("a.svg", "1"), artifact("b.md", "1")];
    expect(freshArtifacts(null, before)).toEqual([]); // opening a thread does not make its old artifacts jump out
    expect(freshArtifacts(before, before)).toEqual([]);
    expect(freshArtifacts(before, [artifact("c.svg", "2"), ...before])).toEqual(["c.svg"]);
    expect(freshArtifacts(before, [artifact("a.svg", "3"), artifact("b.md", "1")])).toEqual(["a.svg"]); // written again
    expect(freshArtifacts(before, [artifact("b.md", "1")])).toEqual([]); // one went away: nothing to show
  });
});

describe("the sidebar", () => {
  it("advances through visible threads across projects and wraps, without the nine-shortcut limit", () => {
    const state = hub([...Array.from({ length: 12 }, (_, i) => thread(`a${i}`, "a")), thread("b", "b")]);
    expect(nextSidebarThread(state, new Set(), "a5")?.id).toBe("b");
    expect(nextSidebarThread(state, new Set(), "a11")?.id).toBe("b");
    expect(nextSidebarThread(state, new Set(["a"]), "a9")?.id).toBe("a10");
    expect(nextSidebarThread(state, new Set(), "b")?.id).toBe("a0");
    expect(nextSidebarThread(state, new Set(), null)).toBeUndefined();
    expect(nextSidebarThread(hub([thread("only", "a")]), new Set(), "only")).toBeUndefined();
  });

  it("draws every project, one with no thread yet included, so its + can start the first thread", () => {
    expect(sidebarGroups(hub([])).map((g) => [g.workspace.id, g.threads.length])).toEqual([["a", 0], ["b", 0]]);
  });

  it("keeps projects where they are when a thread in a lower one starts or becomes active", () => {
    expect(sidebarGroups(hub([thread("1", "b")])).map((g) => [g.workspace.id, g.threads.length])).toEqual([["a", 0], ["b", 1]]);
    expect(sidebarGroups(hub([thread("new", "b"), thread("old", "a")])).map((g) => g.workspace.id)).toEqual(["a", "b"]);
  });

  it("numbers the threads the way the sidebar draws them", () => {
    const threads = [thread("1", "a"), thread("2", "b"), ...Array.from({ length: 8 }, (_, i) => thread(`a${i}`, "a"))];
    const state = hub(threads);
    const groups = sidebarGroups(state);
    expect(groups.map((g) => g.workspace.id)).toEqual(["a", "b"]);
    const drawn = groups.flatMap((g) => visibleThreads(g, false, "a7")).map((t) => t.id);
    expect(drawn).toEqual(["1", "a0", "a1", "a2", "a3", "a4", "a7", "2"]); // six of a workspace, and always the open one
    expect(numberedThreads(state, new Set(), "a7").map((t) => t.id)).toEqual(drawn);
    expect(numberedThreads(state, new Set(["a"]), null)).toHaveLength(9);
  });

  it("draws a branch under the thread it came from, and on its own when that thread is not listed", () => {
    const state = hub([thread("new", "a"), thread("kid", "a", { parentId: "root" }), thread("root", "a"), thread("grandkid", "a", { parentId: "kid" }), thread("orphan", "a", { parentId: "archived" }), thread("far", "b", { parentId: "root" })]);
    const [a, b] = sidebarGroups(state);
    expect(a?.threads.map((t) => [t.id, a.depth.get(t.id)])).toEqual([["new", 0], ["root", 0], ["kid", 1], ["grandkid", 2], ["orphan", 0]]);
    expect(b?.threads.map((t) => [t.id, b.depth.get(t.id)])).toEqual([["far", 0]]);
    // Two records that name each other are still each drawn once.
    const loop = sidebarGroups(hub([thread("x", "a", { parentId: "y" }), thread("y", "a", { parentId: "x" })]))[0];
    expect(loop?.threads.map((t) => t.id).sort()).toEqual(["x", "y"]);
  });

  it("says where a thread works", () => {
    expect(threadWhere(thread("1", "a"))).toBe("no folder");
    expect(threadWhere(thread("1", "a", { folders: [{ path: "/x/.worktrees/reader/t", role: "primary", access: "write", worktree: { repo: "/x/reader", branch: "feat/t" } }, { path: "/lib", role: "extra", access: "read" }] }))).toBe("reader · feat/t +1");
    expect(threadWhere(thread("1", "a", { folders: [{ path: "/lib", role: "extra", access: "write" }] }))).toBe("1 added folder");
  });

});

describe("the artifacts panel: what each thread has open", () => {
  it("keeps each thread's open artifact when you open one in another thread", () => {
    const opened = new Map<string, string>();
    rememberOpened(opened, "t1", "notes-sync.html");
    rememberOpened(opened, "t2", "flow.svg");
    expect(opened.get("t1")).toBe("notes-sync.html");
    expect(opened.get("t2")).toBe("flow.svg");
  });

  it("forgets it only in the thread where you went back to the list", () => {
    const opened = new Map([["t1", "a.md"], ["t2", "b.md"]]);
    rememberOpened(opened, "t2", null);
    expect([...opened]).toEqual([["t1", "a.md"]]);
  });
});

describe("the artifacts panel: open across threads", () => {
  // Each thread gets a new panel (the conversation's window is keyed by thread). Left open, it must open open.
  const render = (startOpen: boolean | undefined) =>
    renderToStaticMarkup(
      createElement(ArtifactDock, { thread: thread("t2", "a"), connection: {} as Connection, signal: "", toggleSignal: 0, turn: 0, onStatus: () => undefined, ...(startOpen === undefined ? {} : { startOpen }) }),
    );

  it("opens a thread with the panel open when you left it open, even with nothing saved yet", () => {
    expect(render(true)).toContain('aria-label="Artifacts of this thread"');
  });

  it("does not say nothing is saved before the thread's list has come", () => {
    // The first render of a thread just opened is before its list is asked for: it was flashing "Nothing saved yet".
    expect(render(true)).not.toContain("Nothing saved");
  });

  it("starts closed otherwise", () => {
    expect(render(false)).toBe("");
    expect(render(undefined)).toBe("");
  });
});

describe("the artifacts panel: space plays or pauses its video", () => {
  const space = { key: " ", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, repeat: false, defaultPrevented: false };
  it("takes a bare space that lands on the page or the panel", () => {
    expect(spaceGoesToVideo(space, null)).toBe(true);
    expect(spaceGoesToVideo(space, { tagName: "DIV" })).toBe(true);
    expect(spaceGoesToVideo(space, { tagName: "ASIDE", role: null })).toBe(true);
  });
  it("leaves space to where it already means something", () => {
    for (const tagName of ["TEXTAREA", "INPUT", "BUTTON", "A", "VIDEO", "SELECT"]) expect(spaceGoesToVideo(space, { tagName })).toBe(false);
    expect(spaceGoesToVideo(space, { tagName: "DIV", isContentEditable: true })).toBe(false);
    expect(spaceGoesToVideo(space, { tagName: "DIV", role: "button" })).toBe(false);
  });
  it("ignores other keys, modifiers, held keys and handled presses", () => {
    expect(spaceGoesToVideo({ ...space, key: "k" }, null)).toBe(false);
    expect(spaceGoesToVideo({ ...space, shiftKey: true }, null)).toBe(false);
    expect(spaceGoesToVideo({ ...space, metaKey: true }, null)).toBe(false);
    expect(spaceGoesToVideo({ ...space, repeat: true }, null)).toBe(false);
    expect(spaceGoesToVideo({ ...space, defaultPrevented: true }, null)).toBe(false);
  });
});
