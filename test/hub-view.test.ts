import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Connection } from "../src/client/net/connection.ts";
import { ArtifactDock } from "../src/client/view/ArtifactDock.tsx";
import { freshArtifacts, leadVideo, rememberOpened, libraryCounts, libraryGroups, nextSidebarThread, numberedThreads, sidebarGroups, threadWhere, visibleThreads } from "../src/client/view-model/hub.ts";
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
    // The library: one group per work folder, by time alone. The folder that changed last is on top, its newest artifact first.
    const inFolder = (topic: string, item: ArtifactInfo): ArtifactInfo => ({ ...item, topic });
    const groups = libraryGroups({ threads: [], workspaces: [] } as unknown as HubState, [inFolder("a", of("a.mp4", "video", "1")), inFolder("b", of("b.md", "document", "2")), inFolder("a", of("a.csv", "data", "3"))], { project: null, content: null, text: "" });
    expect(groups.map((group) => [group.title, group.artifacts.map((a) => a.rel)])).toEqual([["a", ["a.csv", "a.mp4"]], ["b", ["b.md"]]]);
    expect(artifactContentOf(".PY")).toBe("code");
    expect(artifactContentOf(".zip")).toBeUndefined();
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

  it("starts closed otherwise", () => {
    expect(render(false)).toBe("");
    expect(render(undefined)).toBe("");
  });
});
