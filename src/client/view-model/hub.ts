/** Wording and ordering for the sidebar, the switcher and the knowledge base. Pure functions. */
import { folderName } from "../../shared/folders.ts";
import { ARTIFACT_KIND_LABEL, primaryFolder, slugify } from "../../shared/hub.ts";
import type { ArtifactInfo, ArtifactKind, HubState, ThreadActivity, ThreadFolder, ThreadInfo, WorkspaceInfo } from "../../shared/hub.ts";

export const ACTIVITY_LABEL: Record<ThreadActivity, string> = {
  asleep: "not running",
  starting: "starting",
  idle: "ready",
  working: "working",
  "needs-you": "needs your answer",
  crashed: "crashed",
};

/** The colour of a thread's dot. */
export function activityTone(activity: ThreadActivity): "ok" | "busy" | "bad" | "muted" | "off" {
  switch (activity) {
    case "idle":
      return "ok";
    case "working":
    case "needs-you":
      return "busy";
    case "crashed":
      return "bad";
    case "starting":
      return "muted";
    case "asleep":
      return "off";
  }
}

/** What a folder is called on a chip or in a list: the repository's name for a worktree, else the folder's. */
export function folderLabel(folder: ThreadFolder): string {
  if (folder.role === "notes") return "project notes";
  if (folder.role === "work") return "artifacts";
  return folder.worktree ? folderName(folder.worktree.repo) : folderName(folder.path);
}

/** The line under a thread's title: where it works. "reader · feat/offline-sync", "reader +1", "no folder". */
export function threadWhere(thread: ThreadInfo): string {
  const primary = primaryFolder(thread);
  const others = thread.folders.filter((folder) => folder.role === "extra").length;
  if (!primary) return others > 0 ? `${others} added ${others === 1 ? "folder" : "folders"}` : "no folder";
  const branch = primary.worktree ? ` · ${primary.worktree.branch}` : "";
  return `${folderLabel(primary)}${branch}${others > 0 ? ` +${others}` : ""}`;
}

export interface SidebarGroup {
  workspace: WorkspaceInfo;
  /** As drawn: a thread's branches come right under it. */
  threads: ThreadInfo[];
  /** How far in a thread is drawn: 0, or one more than the thread it was branched from. */
  depth: Map<string, number>;
}

/** Put each branch under the thread it came from, keeping the order (most recent first) among siblings. */
function asTree(threads: readonly ThreadInfo[]): Pick<SidebarGroup, "threads" | "depth"> {
  const ids = new Set(threads.map((thread) => thread.id));
  const children = new Map<string | null, ThreadInfo[]>();
  for (const thread of threads) {
    // A branch whose parent is elsewhere (archived, another workspace) is drawn as a thread of its own.
    const parent = thread.parentId !== undefined && ids.has(thread.parentId) ? thread.parentId : null;
    children.set(parent, [...(children.get(parent) ?? []), thread]);
  }
  const ordered: ThreadInfo[] = [];
  const depth = new Map<string, number>();
  const place = (thread: ThreadInfo, at: number): void => {
    if (depth.has(thread.id)) return; // a damaged record that names itself as an ancestor is drawn once
    depth.set(thread.id, at);
    ordered.push(thread);
    for (const child of children.get(thread.id) ?? []) place(child, at + 1);
  };
  for (const root of children.get(null) ?? []) place(root, 0);
  for (const thread of threads) place(thread, 0); // whatever a loop of parents left out
  return { threads: ordered, depth };
}

/** Workspaces in the order their threads were last active; a workspace with no thread yet comes last. */
export function sidebarGroups(hub: HubState): SidebarGroup[] {
  const groups = new Map<string, SidebarGroup>();
  for (const thread of hub.threads) {
    const workspace = hub.workspaces.find((w) => w.id === thread.workspaceId);
    if (!workspace) continue;
    const group = groups.get(workspace.id);
    if (group) group.threads.push(thread);
    else groups.set(workspace.id, { workspace, threads: [thread], depth: new Map() });
  }
  for (const workspace of hub.workspaces) if (!groups.has(workspace.id)) groups.set(workspace.id, { workspace, threads: [], depth: new Map() });
  return [...groups.values()].map((group) => ({ ...group, ...asTree(group.threads) }));
}

/** How many of a workspace's threads the sidebar shows before "show all". */
export const THREADS_SHOWN = 6;

/** The threads ⌘1 to ⌘9 jump to: the sidebar from the top, as it is drawn. */
export function numberedThreads(hub: HubState, expanded: ReadonlySet<string>, current: string | null): ThreadInfo[] {
  return sidebarGroups(hub)
    .flatMap((group) => visibleThreads(group, expanded.has(group.workspace.id), current))
    .slice(0, 9);
}

/** The first few threads of a workspace, and always the one that is open. */
export function visibleThreads(group: SidebarGroup, expanded: boolean, current: string | null): ThreadInfo[] {
  if (expanded || group.threads.length <= THREADS_SHOWN) return group.threads;
  const shown = group.threads.slice(0, THREADS_SHOWN);
  const open = group.threads.find((thread) => thread.id === current);
  return open && !shown.includes(open) ? [...shown, open] : shown;
}

// ---- the switcher -----------------------------------------------------------------

export type SwitcherItem =
  | { kind: "thread"; key: string; title: string; sub: string; thread: ThreadInfo }
  | { kind: "artifact"; key: string; title: string; sub: string; artifact: ArtifactInfo }
  | { kind: "workspace"; key: string; title: string; sub: string; workspace: WorkspaceInfo }
  | { kind: "action"; key: string; title: string; sub: string; action: "new-thread" | "library" | "overview" };

export const SWITCHER_GROUP_LABEL: Record<SwitcherItem["kind"], string> = { thread: "THREADS", artifact: "ARTIFACTS", workspace: "NEW THREAD IN", action: "GO TO" };

const ACTIONS: SwitcherItem[] = [
  { kind: "action", key: "a:new", title: "New thread", sub: "⌘N", action: "new-thread" },
  { kind: "action", key: "a:overview", title: "Overview of this thread", sub: "context, memory, explainer", action: "overview" },
  { kind: "action", key: "a:library", title: "Knowledge base", sub: "⌘B", action: "library" },
];

/** Every word of the query must appear somewhere in the item's text. Case does not matter. */
function matches(query: string, text: string): boolean {
  const hay = text.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((word) => hay.includes(word));
}

const MAX_PER_GROUP = 8;

/** What ⌘K lists for a query: threads, then artifacts, then workspaces, then places to go. */
export function switcherItems(hub: HubState, artifacts: readonly ArtifactInfo[], query: string, now: number, relative: (iso: string, now: number) => string): SwitcherItem[] {
  const workspaceName = (id: string | undefined) => hub.workspaces.find((w) => w.id === id)?.name ?? "";
  const threads = hub.threads
    .map((thread): SwitcherItem => ({ kind: "thread", key: `t:${thread.id}`, title: thread.title, sub: [workspaceName(thread.workspaceId), threadWhere(thread), ACTIVITY_LABEL[thread.activity], relative(thread.lastActive, now)].filter(Boolean).join(" · "), thread }))
    .filter((item) => matches(query, `${item.title} ${item.sub}`));
  const found = artifacts
    .map((artifact): SwitcherItem => {
      const owner = hub.threads.find((thread) => thread.id === artifact.threadId)?.title ?? artifact.topic;
      return { kind: "artifact", key: `f:${artifact.rel}`, title: artifact.title, sub: [ARTIFACT_KIND_LABEL[artifact.kind].toLowerCase(), artifact.detail, `${workspaceName(artifact.workspaceId) || artifact.project} / ${owner}`].filter(Boolean).join(" · "), artifact };
    })
    .filter((item) => query.trim() !== "" && matches(query, `${item.title} ${item.sub}`));
  const workspaces = hub.workspaces
    .filter((workspace) => workspace.folders.length > 0)
    .map((workspace): SwitcherItem => ({ kind: "workspace", key: `w:${workspace.id}`, title: workspace.name, sub: workspace.folders.map(folderName).join(", "), workspace }))
    .filter((item) => query.trim() !== "" && matches(query, `${item.title} ${item.sub}`));
  const actions = ACTIONS.filter((item) => matches(query, item.title));
  return [...threads.slice(0, query.trim() === "" ? 12 : MAX_PER_GROUP), ...found.slice(0, MAX_PER_GROUP), ...workspaces.slice(0, 4), ...actions];
}

// ---- the knowledge base -------------------------------------------------------------

export const KIND_ORDER: readonly ArtifactKind[] = ["explainer", "diagram", "problems", "snapshot", "note"];

export interface LibraryGroup {
  /** "Workspace / thread", or "project / topic" for a work folder no thread owns. */
  key: string;
  title: string;
  sub: string;
  threadId?: string;
  artifacts: ArtifactInfo[];
}

export interface LibraryFilter {
  /** A knowledge base project, or null for all. */
  project: string | null;
  kind: ArtifactKind | null;
  text: string;
}

/** Artifacts grouped by work folder, the folder with the newest artifact first. */
export function libraryGroups(hub: HubState, artifacts: readonly ArtifactInfo[], filter: LibraryFilter): LibraryGroup[] {
  const groups = new Map<string, LibraryGroup>();
  for (const artifact of artifacts) {
    if (filter.project !== null && artifact.project !== filter.project) continue;
    if (filter.kind !== null && artifact.kind !== filter.kind) continue;
    if (filter.text.trim() !== "" && !matches(filter.text, `${artifact.title} ${artifact.project} ${artifact.topic} ${artifact.detail ?? ""}`)) continue;
    const key = `${artifact.project}/${artifact.topic}`;
    let group = groups.get(key);
    if (!group) {
      const thread = hub.threads.find((t) => t.id === artifact.threadId);
      const workspace = hub.workspaces.find((w) => w.id === artifact.workspaceId);
      group = { key, title: thread?.title ?? artifact.topic, sub: workspace ? `${workspace.name} · ${artifact.topic}` : artifact.project, ...(thread ? { threadId: thread.id } : {}), artifacts: [] };
      groups.set(key, group);
    }
    group.artifacts.push(artifact);
  }
  for (const group of groups.values()) group.artifacts.sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || b.modified.localeCompare(a.modified));
  return [...groups.values()];
}

/** How many artifacts there are of each kind and in each project, for the filter list. */
export function libraryCounts(artifacts: readonly ArtifactInfo[]): { projects: Array<{ project: string; count: number }>; kinds: Array<{ kind: ArtifactKind; count: number }> } {
  const projects = new Map<string, number>();
  const kinds = new Map<ArtifactKind, number>();
  for (const artifact of artifacts) {
    projects.set(artifact.project, (projects.get(artifact.project) ?? 0) + 1);
    kinds.set(artifact.kind, (kinds.get(artifact.kind) ?? 0) + 1);
  }
  return {
    projects: [...projects].map(([project, count]) => ({ project, count })).sort((a, b) => b.count - a.count || a.project.localeCompare(b.project)),
    kinds: KIND_ORDER.filter((kind) => kinds.has(kind)).map((kind) => ({ kind, count: kinds.get(kind) ?? 0 })),
  };
}

/** The branch a new thread's worktree is offered: "feat/offline-sync". */
export function suggestedBranch(title: string): string {
  return title.trim() === "" ? "" : `feat/${slugify(title)}`;
}

/** The home folder, shortened to "~", where the path starts with one. A guess from the path's shape: the page does not know the home folder. */
export function tildePath(path: string): string {
  return path.replace(/^\/(?:Users|home)\/[^/]+/, "~");
}

/** What changed between two listings: artifacts that are new, or were written again. */
export function freshArtifacts(before: readonly ArtifactInfo[] | null, now: readonly ArtifactInfo[]): string[] {
  if (before === null) return []; // the first look at a thread: what is there was there before
  const seen = new Map(before.map((artifact) => [artifact.rel, artifact.modified]));
  return now.filter((artifact) => seen.get(artifact.rel) !== artifact.modified).map((artifact) => artifact.rel);
}

