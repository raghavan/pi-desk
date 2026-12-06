import { describe, expect, it } from "vitest";
import { freshArtifacts, numberedThreads, sidebarGroups, switcherItems, threadWhere, visibleThreads } from "../src/client/view-model/hub.ts";
import type { ArtifactInfo, HubState, ThreadInfo } from "../src/shared/hub.ts";

const artifact = (rel: string, modified: string): ArtifactInfo => ({ path: `/kb/${rel}`, rel, kind: "diagram", title: rel, modified, project: "p", topic: "t", view: "image" });
const thread = (id: string, workspaceId: string, extra: Partial<ThreadInfo> = {}): ThreadInfo => ({ id, workspaceId, title: `Thread ${id}`, created: "2026-01-01T00:00:00Z", lastActive: "2026-01-01T00:00:00Z", folders: [], memory: { project: workspaceId }, activity: "asleep", ...extra });
const hub = (threads: ThreadInfo[]): HubState => ({ workspaces: [{ id: "a", name: "A", folders: ["/a"], kbProject: "a" }, { id: "b", name: "B", folders: [], kbProject: "b" }], threads, archived: [], kbRoot: "/kb", folderDialog: false });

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

describe("the sidebar and the switcher", () => {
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

  it("finds threads by every word, and artifacts only when asked", () => {
    const state = hub([thread("1", "a", { title: "Offline save queue" }), thread("2", "b", { title: "Reading progress" })]);
    const relative = () => "";
    expect(switcherItems(state, [artifact("flow.svg", "1")], "", 0, relative).map((i) => i.kind)).toEqual(["thread", "thread", "action", "action", "action"]);
    expect(switcherItems(state, [artifact("flow.svg", "1")], "queue offline", 0, relative).map((i) => i.title)).toEqual(["Offline save queue"]);
    expect(switcherItems(state, [artifact("flow.svg", "1")], "flow", 0, relative).map((i) => i.kind)).toEqual(["artifact"]);
  });
});
