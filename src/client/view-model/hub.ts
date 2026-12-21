/** Wording and ordering for the sidebar and the knowledge base. Pure functions. */
import { folderName } from "../../shared/folders.ts";
import { ARTIFACT_CONTENT_ORDER, primaryFolder } from "../../shared/hub.ts";
import type { ArtifactContent, ArtifactInfo, HubState, ThreadActivity, ThreadFolder, ThreadInfo, WorkspaceInfo } from "../../shared/hub.ts";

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

/**
 * Workspaces in the order they were added, which activity never changes: starting or
 * using a thread must not move the projects under the pointer. Threads inside one are most recent first.
 * A project with no open thread (none yet, or all archived) is left out; a new project starts with one.
 */
export function sidebarGroups(hub: HubState): SidebarGroup[] {
  const groups = new Map<string, SidebarGroup>(hub.workspaces.map((workspace) => [workspace.id, { workspace, threads: [], depth: new Map() }]));
  for (const thread of hub.threads) groups.get(thread.workspaceId)?.threads.push(thread);
  return [...groups.values()].filter((group) => group.threads.length > 0).map((group) => ({ ...group, ...asTree(group.threads) }));
}

/** How many of a workspace's threads the sidebar shows before "show all". */
export const THREADS_SHOWN = 6;

/** The threads ⌘1 to ⌘9 jump to: the sidebar from the top, as it is drawn. */
export function numberedThreads(hub: HubState, expanded: ReadonlySet<string>, current: string | null): ThreadInfo[] {
  return sidebarGroups(hub)
    .flatMap((group) => visibleThreads(group, expanded.has(group.workspace.id), current))
    .slice(0, 9);
}

/** After archiving, move down the drawn sidebar, wrapping at the end. */
export function nextSidebarThread(hub: HubState, expanded: ReadonlySet<string>, current: string | null): ThreadInfo | undefined {
  const drawn = sidebarGroups(hub).flatMap((group) => visibleThreads(group, expanded.has(group.workspace.id), current));
  const index = drawn.findIndex((thread) => thread.id === current);
  return index < 0 || drawn.length < 2 ? undefined : drawn[(index + 1) % drawn.length];
}

/** The first few threads of a workspace, and always the one that is open. */
export function visibleThreads(group: SidebarGroup, expanded: boolean, current: string | null): ThreadInfo[] {
  if (expanded || group.threads.length <= THREADS_SHOWN) return group.threads;
  const shown = group.threads.slice(0, THREADS_SHOWN);
  const open = group.threads.find((thread) => thread.id === current);
  return open && !shown.includes(open) ? [...shown, open] : shown;
}

/** Every word of the query must appear somewhere in the item's text. Case does not matter. */
function matches(query: string, text: string): boolean {
  const hay = text.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((word) => hay.includes(word));
}

// ---- the knowledge base -------------------------------------------------------------

export interface LibraryFilter {
  /** A knowledge base project, or null for all. */
  project: string | null;
  /** A content type (video, code…), or null for all. */
  content: ArtifactContent | null;
  text: string;
}

/** The file's own name: "notes.md" of "projects/p/work/t/specs/notes.md". */
export const fileName = (artifact: Pick<ArtifactInfo, "rel">): string => artifact.rel.split("/").at(-1) ?? artifact.rel;

/** What made an artifact, in the list: the thread that owns its work folder, else the folder's name. */
export const madeIn = (artifact: Pick<ArtifactInfo, "threadTitle" | "topic">): string => artifact.threadTitle ?? artifact.topic;

/**
 * The library's list: the artifacts that pass the filters, the most recently changed first. The words typed are
 * looked for in everything a row shows: the title, the line on what it is, the thread that made it, the file's name.
 */
export function libraryItems(artifacts: readonly ArtifactInfo[], filter: LibraryFilter): ArtifactInfo[] {
  return artifacts
    .filter((artifact) => filter.project === null || artifact.project === filter.project)
    .filter((artifact) => filter.content === null || artifact.content === filter.content)
    .filter((artifact) => filter.text.trim() === "" || matches(filter.text, [artifact.title, artifact.summary, artifact.detail, artifact.threadTitle, artifact.project, artifact.topic, fileName(artifact)].filter(Boolean).join(" ")))
    .sort((a, b) => b.modified.localeCompare(a.modified));
}

/** How many artifacts a work folder holds, by "project/topic": what an archived thread saved. */
export function savedCounts(artifacts: readonly ArtifactInfo[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const artifact of artifacts) counts.set(`${artifact.project}/${artifact.topic}`, (counts.get(`${artifact.project}/${artifact.topic}`) ?? 0) + 1);
  return counts;
}

/** How many there are in each project, the largest first: the project filter's counts. */
export function projectCounts(items: ReadonlyArray<{ project: string }>): Array<{ project: string; count: number }> {
  const projects = new Map<string, number>();
  for (const item of items) projects.set(item.project, (projects.get(item.project) ?? 0) + 1);
  return [...projects].map(([project, count]) => ({ project, count })).sort((a, b) => b.count - a.count || a.project.localeCompare(b.project));
}

/**
 * What the library's list says when it shows nothing. While a question failed it says nothing more: the error is
 * shown, and "Looking for…" beside it would say the answer is still coming.
 */
export function libraryNote(state: {
  /** The archived threads are shown, not artifacts. */
  archived: boolean;
  /** The words the archived threads shown were searched for ("" for all of them), or null while none have come. */
  searched: string | null;
  project: string | null;
  /** How many artifacts there are, or null while none have come. */
  artifacts: number | null;
  /** How many of them the "open threads only" tick leaves. */
  listed: number;
  openOnly: boolean;
  failed: boolean;
}): string {
  if (state.archived) {
    if (state.searched === null) return state.failed ? "" : "Looking for archived threads…";
    if (state.searched !== "") return "No archived thread has all these words in its title or in what you wrote.";
    return state.project !== null ? "No archived thread in this project." : "No thread is archived.";
  }
  if (state.artifacts === null) return state.failed ? "" : "Reading the knowledge base…";
  if (state.listed > 0) return "Nothing matches these filters.";
  if (state.openOnly && state.artifacts > 0) return "No open thread has saved anything yet. Untick Open threads only to see what closed threads left.";
  return "Nothing in the knowledge base yet. Ask Pi in a thread for an explainer, a diagram or a summary: what it saves appears here.";
}

/** The entry an arrow key moves to: the next or previous one, staying at the ends; the first when none is chosen. */
export function stepChoice(keys: readonly string[], current: string | null, step: 1 | -1): string | null {
  if (keys.length === 0) return null;
  const at = current === null ? -1 : keys.indexOf(current);
  if (at === -1) return keys[0] ?? null;
  return keys[Math.min(keys.length - 1, Math.max(0, at + step))] ?? null;
}

/** How many artifacts there are of each content type and in each project, for the filter list. */
export function libraryCounts(artifacts: readonly ArtifactInfo[]): { projects: Array<{ project: string; count: number }>; contents: Array<{ content: ArtifactContent; count: number }> } {
  const contents = new Map<ArtifactContent, number>();
  for (const artifact of artifacts) contents.set(artifact.content, (contents.get(artifact.content) ?? 0) + 1);
  return {
    projects: projectCounts(artifacts),
    contents: ARTIFACT_CONTENT_ORDER.filter((content) => contents.has(content)).map((content) => ({ content, count: contents.get(content) ?? 0 })),
  };
}

/** The home folder, shortened to "~", where the path starts with one. A guess from the path's shape: the page does not know the home folder. */
export function tildePath(path: string): string {
  return path.replace(/^\/(?:Users|home)\/[^/]+/, "~");
}

/**
 * The thread's lead video: what the artifacts panel shows large, at the top.
 * The video saved most recently, whether it is an explainer or a plain video file.
 * It is decided from what is on disk, by time alone, with no model asked. So it is
 * the same every time you look, and it changes only when a newer video is saved.
 * A thread with no video has none, and the panel has no hero.
 */
export function leadVideo(artifacts: readonly ArtifactInfo[]): ArtifactInfo | undefined {
  let lead: ArtifactInfo | undefined;
  for (const artifact of artifacts) {
    if (artifact.content !== "video" || (artifact.view !== "explainer" && artifact.view !== "video")) continue;
    if (lead === undefined || artifact.modified > lead.modified) lead = artifact; // on a tie, the one listed first stays
  }
  return lead;
}

/**
 * The artifact each thread has open in the panel, by its `rel`: the window's memory only, gone when it closes.
 * The panel is drawn anew for each thread, so this is what brings you back to what you were reading there.
 */
export type OpenedArtifacts = Map<string, string>;

/** Remember (or with null, forget) the artifact open in one thread; the other threads keep theirs. */
export function rememberOpened(opened: OpenedArtifacts | undefined, threadId: string, rel: string | null): void {
  if (opened === undefined) return;
  if (rel === null) opened.delete(threadId);
  else opened.set(threadId, rel);
}

/** What changed between two listings: artifacts that are new, or were written again. */
export function freshArtifacts(before: readonly ArtifactInfo[] | null, now: readonly ArtifactInfo[]): string[] {
  if (before === null) return []; // the first look at a thread: what is there was there before
  const seen = new Map(before.map((artifact) => [artifact.rel, artifact.modified]));
  return now.filter((artifact) => seen.get(artifact.rel) !== artifact.modified).map((artifact) => artifact.rel);
}


/** What a space bar press lands on, as far as deciding who gets it. */
export interface SpaceTarget {
  tagName: string;
  isContentEditable?: boolean;
  role?: string | null;
}

const SPACE_OWNERS = new Set(["INPUT", "TEXTAREA", "SELECT", "BUTTON", "A", "SUMMARY", "VIDEO", "AUDIO", "IFRAME"]);
const SPACE_ROLES = new Set(["button", "link", "checkbox", "radio", "switch", "tab", "menuitem", "option", "slider", "textbox", "combobox"]);

/**
 * Whether a space bar press goes to the artifacts panel's video (play or pause) rather than
 * to where it landed. Only a bare space, never with a modifier, and never where space already
 * means something: typing in a box, pressing a button, or a focused video, which plays itself.
 */
export function spaceGoesToVideo(key: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; repeat: boolean; defaultPrevented: boolean }, target: SpaceTarget | null): boolean {
  if (key.key !== " " || key.metaKey || key.ctrlKey || key.altKey || key.shiftKey || key.repeat || key.defaultPrevented) return false;
  if (target === null) return true;
  if (target.isContentEditable === true || SPACE_OWNERS.has(target.tagName.toUpperCase())) return false;
  return !SPACE_ROLES.has((target.role ?? "").toLowerCase());
}
