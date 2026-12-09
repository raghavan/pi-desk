/**
 * ThreadHub: every workspace and thread, and the Pi process of each thread
 * that is open.
 *
 *   browser sockets ──► web server ──► ThreadHub ──► AgentHost (thread A) ──► Pi
 *                                           │──────► AgentHost (thread B) ──► Pi
 *                                           └──────► WorkspaceStore (one JSON file)
 *
 * An `AgentHost` is still exactly one conversation with one Pi process in one
 * working folder; nothing about that changed. The hub decides which hosts
 * exist. A thread's host is started the first time the thread is opened and
 * keeps running when you look at another thread, so several threads can work
 * at once; when more than a handful are running, the ones nobody is looking
 * at and that are doing nothing are stopped again (their sessions are on
 * disk, so opening one later resumes it).
 *
 * The hub is also where a thread meets the knowledge base: which folders it
 * may use, where its artifacts go, and what its overview says.
 *
 * Java analogy: a registry of actors keyed by id, with lazy creation and an
 * idle-eviction policy, in front of a small repository.
 */
import { randomBytes } from "node:crypto";
import { parseThreadToolRequest } from "../shared/thread-tool-wire.ts";
import type { ThreadToolRequest } from "../shared/thread-tool-wire.ts";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { MAX_FOLDERS, checkFolder } from "../pi-extension/folder-list.ts";
import { contextFileFor } from "../pi-extension/prompt-context.ts";
import { artifactPrompt } from "../shared/artifact-prompts.ts";
import { folderName } from "../shared/folders.ts";
import { answerMessage, applyIntentAction, applyIntentCall, areaOf, formatIntentNote, intentForPage, noteChangedFolder, splitIntent } from "../shared/intent.ts";
import type { IntentAction, IntentCall, ThreadIntent } from "../shared/intent.ts";
import type { MemoryPaths } from "../shared/folders.ts";
import { DEFAULT_THREAD_TITLE, MAX_CHANGED_LISTED, MAX_THREAD_FOLDERS, MAX_TITLE_CHARS, MAX_WORKSPACES, NO_FOLDER_PROJECT, NO_FOLDER_WORKSPACE, defaultMemoryProject, isKbProject, isKbTopic, slugify, titleFromMessage } from "../shared/hub.ts";
import type {
  ArtifactInfo,
  ArtifactRequest,
  ExplainerAnswer,
  FolderAccess,
  FolderFacts,
  HubState,
  MemoryChoice,
  MemoryPlaces,
  NewThreadFolder,
  OverviewAnswer,
  OverviewFolder,
  ThreadActivity,
  MemoryFile,
  ThreadFolder,
  ThreadInfo,
  WorkspaceInfo,
} from "../shared/hub.ts";
import type { AppAction, AppState } from "../shared/state/app-state.ts";
import { MAX_RECEIPTS, OutcomeError, approvedLessons, editOutcome, interruptRunning, markStageRun, workflowPrompt } from "../shared/outcomes.ts";
import type { OutcomeAnswer, OutcomeEdit, OutcomeRecord, RunReceipt } from "../shared/outcomes.ts";
import { OutcomeStore } from "./outcome-store.ts";
import { HostError } from "./agent-host.ts";
import type { AgentHost } from "./agent-host.ts";
import { listArtifacts, memoryPlaces, projectDir, readArtifactText, readExplainer, saveSnapshot, workDir } from "./knowledge.ts";
import { buildNarration, findKokoroPython } from "./narration.ts";
import { contextParts, memoryFiles, messageCount } from "./overview.ts";
import { forkStoredSession, listStoredSessions } from "./session-list.ts";
import type { StoredSession } from "./session-list.ts";
import type { QueryAnswerer } from "./web-server.ts";
import type { StoreData, StoredFolder, StoredThread, StoredWorkspace, WorkspaceStore } from "./workspace-store.ts";
import { WorktreeError, addWorktree, changedFiles, currentBranch, folderFacts, worktreePath } from "./worktrees.ts";

/** What the hub needs to build one thread's `AgentHost`. `main.ts` turns this into the real thing; tests into a scripted one. */
export interface HostSpec {
  threadId: string;
  threadTool: (request: ThreadToolRequest) => Promise<unknown>;
  /** Pi's working folder. */
  projectDir: string;
  /** `projectDir` is Pi Desk's own empty folder: the thread has no folder of its own. */
  noFolder: boolean;
  /** The file through which this thread's gate learns its folders. Each thread has its own. */
  foldersFile: string;
  folderStore: { load(sessionId: string): string[]; save(sessionId: string, folders: readonly string[], readOnly?: readonly string[]): void };
  /** Which of these folders (real paths) Pi may only read. */
  readOnlyFolders: (folders: readonly string[]) => readonly string[];
  /** Places inside those folders that stay closed to every tool: the knowledge base's `traces` folders. */
  sealedFolders: () => readonly string[];
  onFolders: (folders: readonly string[]) => void;
  /** The thread's places in the knowledge base, as they are now: what Pi is told its memory is. */
  memory: () => MemoryPaths;
  /** The session file to resume, if the thread has one. */
  sessionFile: () => string | undefined;
  /** What Pi is told about the thread's intent with the next prompt. */
  intentNote: () => string;
  /** Pi called `set_intent`. */
  onIntent: (call: IntentCall) => void;
}

export interface ReaderLike extends QueryAnswerer {
  setFolders(folders: readonly string[]): void;
  stop(): Promise<void>;
}

export interface HubOptions {
  store: WorkspaceStore;
  kbRoot: string;
  stateDir: string;
  /** Pi's working folder for threads that have none. */
  conversationsDir: string;
  /** A private folder for the gates' folder lists. */
  foldersDir: string;
  folderDialog: boolean;
  makeHost: (spec: HostSpec) => AgentHost;
  /** `sealed`: asked on each read for the places inside the thread's folders that the reader must not open either. */
  makeReader?: (projectDir: string, sealed: () => readonly string[]) => ReaderLike;
  listSessions?: (cwd: string) => Promise<StoredSession[]>;
  /** Copies a session file for a branch (`forkStoredSession`). Tests replace it. */
  forkSession?: (sessionFile: string, cwd: string) => Promise<string>;
  /** How many Pi processes may run before idle ones nobody is looking at are stopped. */
  maxLive?: number;
  /** How long a thread is left alone after the last page left it. Tests shorten it. */
  graceAfterLeavingMs?: number;
  now?: () => Date;
  /** The folders a session had before threads existed (`folder-store.ts`), for sessions taken in as threads. */
  legacyFolders?: (sessionId: string) => string[];
  /** Builds narration. Tests replace it. */
  narrate?: typeof buildNarration;
}

/** How long after the last page left a thread its Pi is safe from being stopped: a request sent just before leaving may still be on its way. */
const GRACE_AFTER_LEAVING_MS = 5_000;

interface Live {
  started: Promise<void>;
  /** When the last page stopped showing it; for one no page has shown yet, when it was started. 0 while a page shows it. */
  leftAt: number;
  /** The sealed places as the gate was last told them (JSON). */
  sealedKey: string;
  host: AgentHost;
  reader: ReaderLike | null;
  unsubscribe: () => void;
  activity: ThreadActivity;
  /** How many sockets are showing this thread. */
  viewers: number;
  lastViewed: number;
  /** The run going on now, counted in memory and written when it starts and ends. */
  run?: OpenRun;
  /** The last run that ended: Pi's usage figures for it arrive just after, and are added then. */
  lastRun?: { id: string; baseTokens: number | null; baseCost: number | null };
}

interface OpenRun {
  id: string;
  startedMs: number;
  baseTokens: number | null;
  baseCost: number | null;
  permissions: number;
  retries: number;
  failedTools: number;
}

const DEFAULT_MAX_LIVE = 4;
const OPEN_ELSEWHERE = "This thread is open in another Pi Desk window. Use it there, or close that window first.";

/** What a thread's lock file says: which server has the thread open. */
interface ThreadLock {
  pid: number;
  /** One per hub, so that two hubs in one process (tests) are told apart. */
  owner: string;
}

function readLock(file: string): ThreadLock | null {
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof value !== "object" || value === null) return null;
    const { pid, owner } = value as Record<string, unknown>;
    return typeof pid === "number" && Number.isInteger(pid) && pid > 0 && typeof owner === "string" ? { pid, owner } : null;
  } catch {
    return null;
  }
}

/** Is a process with this id running? (Signal 0 sends nothing; it only asks.) */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"; // there, but not ours to signal
  }
}
/** A memory file is a few pages of instructions; one larger than this is not shown. */
const MAX_MEMORY_TEXT_BYTES = 512 * 1024;

const real = (path: string): string => {
  try {
    return realpathSync.native(path); // the spelling the disk has, so that comparisons hold on a case-insensitive disk
  } catch {
    return path;
  }
};
const isDir = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};
const newId = (): string => randomBytes(6).toString("hex");

// A snapshot is a markdown file, and what goes into it (names of changed files, titles, paths) is not Pi Desk's
// to choose: a file can be named so that it reads as a heading or a link. Each is written so that it cannot.

/** On one line: a line break or control character in a name cannot start a heading or a list of its own. */
const oneLine = (text: string): string => text.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ");
/** As plain words: nothing in it is read as markdown (a link, a code span, a tag). */
const plain = (text: string): string => oneLine(text).replace(/[\\`[\]<>]/g, "\\$&");
/** As a code span, which a backtick in the name cannot close. */
const code = (text: string): string => `\`${oneLine(text).replace(/`/g, "'")}\``;

/**
 * What a run added to the session's totals. Unknown (null) when either end is unknown, or when the totals went
 * down (a new session): never a guess, and never zero for "not reported".
 */
export function usageGrowth(base: { baseTokens: number | null; baseCost: number | null }, now: { tokens: number | null; cost: number | null }): { tokens: number | null; estimatedCost: number | null } {
  const grow = (from: number | null, to: number | null) => (from === null || to === null || to < from ? null : to - from);
  return { tokens: grow(base.baseTokens, now.tokens), estimatedCost: grow(base.baseCost, now.cost) };
}

/** Pi finished a turn in it that you have not seen yet. */
export function waitsForReview(thread: Pick<StoredThread, "queuedAt" | "reviewedAt">): boolean {
  if (thread.queuedAt === undefined) return false;
  return thread.reviewedAt === undefined || Date.parse(thread.reviewedAt) < Date.parse(thread.queuedAt);
}

export function activityOf(state: AppState): ThreadActivity {
  switch (state.agent.phase) {
    case "starting":
      return "starting";
    case "crashed":
      return "crashed";
    case "stopped":
      return "asleep";
    case "ready":
      return state.permissions.length > 0 ? "needs-you" : state.run.phase === "idle" ? "idle" : "working";
  }
}

export class ThreadHub {
  private readonly options: HubOptions;
  private data: StoreData;
  private readonly live = new Map<string, Live>();
  private readonly listeners = new Set<(hub: HubState) => void>();
  private readonly navigation = new Set<(source: string, target: string) => void>();
  private readonly narrating = new Set<string>();
  /** Topics promised to threads that are still being made (their worktrees take a moment), as `<project>/<topic>`. */
  private readonly reserved = new Set<string>();
  /** Threads whose Pi is being stopped. A thread is not started again until its old Pi is gone: two on one session file would corrupt it. */
  private readonly stopping = new Map<string, Promise<unknown>>();
  /** Names this hub in the lock files of the threads it has open. */
  private readonly lockOwner = newId();
  /** The threads this hub holds the lock of. */
  private readonly held = new Set<string>();
  /** Threads whose receipts were looked through for runs a killed server left "running". */
  private readonly receiptsChecked = new Set<string>();
  /** Threads already told that their work folder could not be made: said once, not before every prompt. */
  private readonly noWorkDirSaid = new Set<string>();
  private frontId: string | null = null;
  private outcomeStore: OutcomeStore | null = null;
  private readonly outcomeListeners = new Set<(threadId: string) => void>();
  private clock = 0;
  private stopped = false;

  constructor(options: HubOptions) {
    // As a plain path: "kb/" and "kb" are one folder, and the comparisons below are made by spelling.
    this.options = { ...options, kbRoot: resolve(options.kbRoot) };
    this.data = options.store.read();
  }

  // ---- start ------------------------------------------------------------------

  /**
   * Decide which thread the window opens on. Without a folder: the most recent
   * conversation in any project. In a folder: its most recent thread. A new one
   * only with `fresh`, or when there is none. Sessions Pi already has
   * for the folder are taken in as threads first, so nothing from before
   * workspaces existed is lost.
   */
  async init(launch: { projectDir: string; noFolder: boolean; fresh: boolean }): Promise<string> {
    let workspaceId = NO_FOLDER_WORKSPACE;
    let cwd = "";
    if (!launch.noFolder) {
      cwd = real(launch.projectDir);
      workspaceId = this.workspaceForFolder(cwd);
    }
    await this.importSessions(workspaceId).catch(() => undefined); // without the old sessions there is still a new thread to open
    // Conversations from before this rule that were given a folder are listed under it from now on.
    for (const thread of this.data.threads.filter((t) => !t.archived && t.workspaceId === NO_FOLDER_WORKSPACE && t.extras.length > 0)) this.fileUnderFolder(thread.id);
    // Started without a folder (the usual launch): the thread a window showed last, in whichever project; failing
    // that the most recent conversation, preferring one that was used over an empty "New thread". In a folder: the
    // same, among that folder's threads. So quitting, or installing a new version, puts you back where you were.
    // Not one that another Pi Desk window has open: this window could not start it.
    const elsewhere = this.heldElsewhereAmong();
    const sorted = this.sorted().filter((thread) => !elsewhere.has(thread.id));
    const candidates = launch.noFolder ? sorted : sorted.filter((thread) => thread.cwd === cwd && thread.workspaceId === workspaceId);
    const latest = launch.fresh ? undefined : (lastViewed(candidates) ?? (launch.noFolder ? (candidates.find((thread) => thread.used) ?? candidates[0]) : candidates[0]));
    const id = latest?.id ?? this.addThread({ workspaceId, title: DEFAULT_THREAD_TITLE, titleAuto: true, cwd, extras: [] });
    this.frontId = id;
    // The other workspaces' old sessions are not needed to open the window.
    void (async () => {
      for (const workspace of this.data.workspaces) if (workspace.id !== workspaceId) await this.importSessions(workspace.id).catch(() => undefined);
    })();
    return id;
  }

  /** The workspace `folder` belongs to: one that lists it, one whose thread made it as a worktree, or a new one named after it. */
  private workspaceForFolder(folder: string): string {
    this.notKnowledgeBase(folder); // also when a project lists it from before this was refused
    this.refresh();
    const listed = this.data.workspaces.find((workspace) => workspace.folders.includes(folder));
    if (listed) return listed.id;
    const owner = this.data.threads.find((thread) => thread.cwd === folder && thread.worktree !== undefined);
    if (owner) return owner.workspaceId;
    return this.addWorkspace(basename(folder) || "Project", [folder]);
  }

  /** Take in the sessions Pi has stored for a workspace's folders that no thread names yet. */
  private async importSessions(workspaceId: string): Promise<void> {
    const list = this.options.listSessions ?? listStoredSessions;
    const folders = workspaceId === NO_FOLDER_WORKSPACE ? [""] : [...(this.workspace(workspaceId)?.folders ?? []), ...this.data.threads.filter((t) => t.workspaceId === workspaceId && t.worktree).map((t) => t.cwd)];
    const found: Array<{ cwd: string; session: StoredSession }> = [];
    for (const cwd of new Set(folders)) {
      const dir = cwd === "" ? this.options.conversationsDir : cwd;
      if (!isDir(dir)) continue;
      for (const session of await list(dir)) if (session.messageCount > 0) found.push({ cwd, session });
    }
    if (found.length === 0) return;
    this.change((data) => {
      if (workspaceId !== NO_FOLDER_WORKSPACE && !data.workspaces.some((w) => w.id === workspaceId)) return;
      const claimed = new Set(data.threads.map((thread) => thread.sessionFile));
      for (const { cwd, session } of found) {
        if (claimed.has(session.path)) continue;
        claimed.add(session.path);
        const named = session.name?.trim() ?? "";
        const title = (named || titleFromMessage(session.firstMessage) || "Untitled").replace(/\s+/g, " ").slice(0, MAX_TITLE_CHARS);
        if (Number.isNaN(session.modified.getTime())) continue; // one session with an unreadable date must not stop the others
        const when = session.modified.toISOString();
        const extras = (this.options.legacyFolders?.(session.id) ?? []).filter((path) => path.startsWith("/") && path !== cwd).map((path): StoredFolder => ({ path, access: "write" }));
        data.threads.push({ id: newId(), workspaceId, title, created: when, lastActive: when, cwd, extras: extras.slice(0, MAX_THREAD_FOLDERS), sessionFile: session.path, sessionId: session.id, used: true, ...(named === "" ? { titleAuto: true } : {}) });
      }
    });
  }

  // ---- what the page is shown -----------------------------------------------------

  subscribe(listener: (hub: HubState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Only pages still viewing the source follow an agent-requested handoff. */
  onNavigate(listener: (source: string, target: string) => void): () => void {
    this.navigation.add(listener);
    return () => this.navigation.delete(listener);
  }

  /** The thread a newly connected page shows. */
  front(): string | null {
    return this.frontId;
  }

  state(): HubState {
    const threads = this.sorted().map((thread) => this.info(thread));
    const workspaces: WorkspaceInfo[] = this.data.workspaces.map((w) => {
      const gone = w.folders.filter((folder) => !isDir(folder));
      return { id: w.id, name: w.name, folders: [...w.folders], ...(gone.length > 0 ? { gone } : {}), kbProject: w.kbProject };
    });
    if (threads.some((thread) => thread.workspaceId === NO_FOLDER_WORKSPACE)) workspaces.push({ id: NO_FOLDER_WORKSPACE, name: "No folder", folders: [], kbProject: NO_FOLDER_PROJECT });
    const archived = this.data.threads.filter((thread) => thread.archived).sort((a, b) => Date.parse(b.lastActive) - Date.parse(a.lastActive)).map((thread) => this.info(thread));
    return { workspaces, threads, archived, kbRoot: this.options.kbRoot, folderDialog: this.options.folderDialog };
  }

  /** Threads that are not archived, most recently active first. */
  private sorted(): StoredThread[] {
    return this.data.threads.filter((thread) => !thread.archived).sort((a, b) => Date.parse(b.lastActive) - Date.parse(a.lastActive));
  }

  private info(thread: StoredThread): ThreadInfo {
    return {
      id: thread.id,
      workspaceId: thread.workspaceId,
      title: thread.title,
      created: thread.created,
      lastActive: thread.lastActive,
      folders: this.foldersOf(thread),
      memory: { project: this.kbProjectOf(thread), ...(thread.topic !== undefined ? { topic: thread.topic } : {}) },
      activity: this.live.get(thread.id)?.activity ?? "asleep",
      ...(thread.parentId !== undefined && this.data.threads.some((t) => t.id === thread.parentId) ? { parentId: thread.parentId } : {}),
      ...(waitsForReview(thread) ? { review: { finishedAt: thread.turnEndedAt ?? thread.queuedAt!, queuedAt: thread.queuedAt! } } : {}),
      ...(thread.intent !== undefined ? { intent: intentForPage(thread.intent) } : {}),
    };
  }

  private workspace(id: string): StoredWorkspace | undefined {
    return this.data.workspaces.find((workspace) => workspace.id === id);
  }

  /** The knowledge base project a thread's memory is in: its own when it has one, else its workspace's. */
  private kbProjectOf(thread: StoredThread): string {
    return thread.kbProject ?? this.workspace(thread.workspaceId)?.kbProject ?? NO_FOLDER_PROJECT;
  }

  /** Is there a project of this name in the knowledge base? */
  private hasProject(project: string): boolean {
    const dir = projectDir(this.options.kbRoot, project);
    return isDir(dir) && this.insideKb(dir);
  }

  /** The thread's work folder in the knowledge base, or null while it has no topic (nothing was saved for it yet). */
  private workDirOf(thread: StoredThread): string | null {
    return thread.topic === undefined ? null : workDir(this.options.kbRoot, this.kbProjectOf(thread), thread.topic);
  }

  /** The knowledge base folders a thread is given, where they exist: the project's notes to read, its own work folder to write. */
  private kbFolders(thread: StoredThread): ThreadFolder[] {
    const folders: ThreadFolder[] = [];
    const project = this.kbProjectOf(thread);
    const notes = projectDir(this.options.kbRoot, project);
    // Not for conversations that belong to no project: that folder holds every such conversation's work folder.
    if (project !== NO_FOLDER_PROJECT && isDir(notes) && this.insideKb(notes)) folders.push({ path: real(notes), role: "notes", access: "read" });
    const work = this.workDirOf(thread);
    if (work !== null && isDir(work) && this.insideKb(work)) folders.push({ path: real(work), role: "work", access: "write" });
    return folders;
  }

  /**
   * The one check that keeps the knowledge base out of Pi's folders: a folder that is the knowledge base, is
   * inside it, or holds it cannot be a project's folder, a thread's, or the folder Pi Desk is opened in. Any of
   * those would let Pi change every project's notes and artifacts, and read the `traces`. A thread reaches its
   * own part of the knowledge base through its memory. Throws with words fit to show.
   */
  private notKnowledgeBase(folder: string): void {
    const kbRoot = real(this.options.kbRoot);
    const path = real(folder);
    if (path === kbRoot || path.startsWith(kbRoot + sep) || kbRoot.startsWith(path + sep)) {
      throw new HostError("That folder is the knowledge base, or is inside it, or holds it. The knowledge base cannot be opened as a project or added as a folder: a thread is given its part of it through its memory.");
    }
  }

  /**
   * The `traces` folders (redacted conversations) inside the knowledge base folders a thread is given. They come
   * along with the project's folder, and must stay closed to every tool and to the reader all the same.
   */
  private sealedFolders(thread: StoredThread): string[] {
    const sealed: string[] = [];
    for (const folder of this.kbFolders(thread)) {
      let names: string[];
      try {
        names = readdirSync(folder.path);
      } catch {
        continue;
      }
      // By any spelling of the name: the disk may not tell "Traces" from "traces".
      for (const name of names) if (name.toLowerCase() === "traces") sealed.push(real(join(folder.path, name)));
    }
    return sealed;
  }

  /**
   * Is this folder really where its path says, in the knowledge base? A link
   * in its place, or anywhere on the way to it, leads elsewhere (to another
   * project, to a `traces` folder, out of the knowledge base) and is not
   * followed; nor is a name that only matches because the disk ignores case.
   */
  private insideKb(dir: string): boolean {
    const root = real(this.options.kbRoot);
    const rel = dir.startsWith(`${this.options.kbRoot}${sep}`) ? dir.slice(this.options.kbRoot.length + 1) : dir.startsWith(root + sep) ? dir.slice(root.length + 1) : null;
    return rel !== null && real(dir) === join(root, rel);
  }

  private foldersOf(thread: StoredThread): ThreadFolder[] {
    return [
      ...(thread.cwd === "" ? [] : [{ path: thread.cwd, role: "primary" as const, access: "write" as const, ...(thread.worktree ? { worktree: thread.worktree } : {}) }]),
      ...thread.extras.map((extra) => ({ path: extra.path, role: "extra" as const, access: extra.access, ...(extra.worktree ? { worktree: extra.worktree } : {}) })),
      ...this.kbFolders(thread),
    ];
  }

  private emit(): void {
    if (this.listeners.size === 0) return;
    const state = this.state();
    for (const listener of this.listeners) {
      try {
        listener(state);
      } catch (err) {
        console.error("[thread-hub] listener threw:", err);
      }
    }
  }

  /** The one place the stored data changes. */
  private change(apply: (data: StoreData) => void): void {
    try {
      this.data = this.options.store.mutate(apply);
    } catch (err) {
      // The file could not be written (disk full, folder gone). The change still holds for as long as this
      // server runs, and the pages are still told: a thread that is working must not look idle because of a disk.
      console.error("[thread-hub] could not save workspaces.json:", err);
      const copy = structuredClone(this.data);
      apply(copy);
      this.data = copy;
    }
    this.emit();
  }

  /** Read the file again: another Pi Desk window may have changed it. Called before anything is decided from the list. */
  private refresh(): void {
    try {
      this.data = this.options.store.read();
    } catch (err) {
      // There, but it could not be read just now. The list as last read is better than none.
      console.error("[thread-hub] could not read workspaces.json:", err);
    }
  }

  // ---- one server per thread --------------------------------------------------------
  //
  // Two Pi Desk servers may run at once (a second `pi-desk` takes a free port) and share the list of threads.
  // Two Pi processes on one session file would corrupt it, so a server marks each thread it opens with a small
  // file beside the list, and lets go of it when the thread's Pi is gone. A file left by a server that is no
  // longer running (its process id is not there) counts for nothing and is taken over.

  private lockFile(threadId: string): string {
    return join(this.options.stateDir, "thread-locks", `${threadId}.lock`);
  }

  /** Has another server, one that is still running, got this thread open? */
  private heldElsewhere(threadId: string): boolean {
    const lock = readLock(this.lockFile(threadId));
    return lock !== null && lock.owner !== this.lockOwner && pidAlive(lock.pid);
  }

  /** The threads other running servers have open. */
  private heldElsewhereAmong(): Set<string> {
    let names: string[] = [];
    try {
      names = readdirSync(join(this.options.stateDir, "thread-locks"));
    } catch {
      // No folder: nothing is held.
    }
    return new Set(names.filter((name) => name.endsWith(".lock")).map((name) => name.slice(0, -".lock".length)).filter((id) => this.heldElsewhere(id)));
  }

  /** Mark the thread as open here. Throws when another running server has it. */
  private hold(threadId: string): void {
    const file = this.lockFile(threadId);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        writeFileSync(file, JSON.stringify({ pid: process.pid, owner: this.lockOwner } satisfies ThreadLock), { flag: "wx", mode: 0o600 }); // "wx": fails if the file is there
        this.held.add(threadId);
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
          // The mark could not be written (disk full, folder gone). The thread is still opened: better than no thread at all.
          console.error("[thread-hub] could not mark a thread as open:", err);
          return;
        }
        if (this.heldElsewhere(threadId)) throw new HostError(OPEN_ELSEWHERE);
        if (readLock(file)?.owner === this.lockOwner) return void this.held.add(threadId);
        rmSync(file, { force: true }); // left by a server that is gone: taken over
      }
    }
    throw new HostError(OPEN_ELSEWHERE); // another server took it in the same moment
  }

  private release(threadId: string): void {
    this.held.delete(threadId);
    const file = this.lockFile(threadId);
    try {
      if (readLock(file)?.owner === this.lockOwner) rmSync(file, { force: true });
    } catch {
      // Left behind, it is taken over once this process is gone.
    }
  }

  /** Let go of every thread held here. For the process's exit, when no Pi of this server is left; `stop` does it too. */
  releaseLocks(): void {
    for (const threadId of [...this.held]) this.release(threadId);
  }

  private thread(id: string): StoredThread {
    const thread = this.data.threads.find((t) => t.id === id && !t.archived);
    if (!thread) throw new HostError("That thread is not in the list any more.");
    return thread;
  }

  private update(id: string, apply: (thread: StoredThread) => void): void {
    this.change((data) => {
      const thread = data.threads.find((t) => t.id === id);
      if (thread) apply(thread);
    });
  }

  // ---- hosts ----------------------------------------------------------------------

  /** A page starts showing a thread: its Pi is started if it is not running. Call `leave` when the page stops showing it. */
  enter(threadId: string): AgentHost {
    const entry = this.ensureLive(threadId);
    entry.viewers++;
    entry.leftAt = 0;
    entry.host.refreshPermissions(); // "read anywhere" is one switch for all threads, and may have been set in another
    entry.lastViewed = ++this.clock;
    this.frontId = threadId;
    this.update(threadId, (thread) => void (thread.viewedAt = new Date().toISOString()));
    this.evict();
    return entry.host;
  }

  leave(threadId: string): void {
    const entry = this.live.get(threadId);
    if (!entry || entry.viewers === 0) return;
    entry.viewers--;
    if (entry.viewers === 0) entry.leftAt = Date.now();
  }

  /** The running host of a thread, if it has one. */
  hostOf(threadId: string): AgentHost | undefined {
    return this.live.get(threadId)?.host;
  }

  readerOf(threadId: string): ReaderLike | undefined {
    return this.live.get(threadId)?.reader ?? undefined;
  }

  private ensureLive(threadId: string): Live {
    const running = this.live.get(threadId);
    if (running) return running;
    if (this.stopped) throw new HostError("Pi Desk is shutting down.");
    if (this.stopping.has(threadId)) throw new HostError("That thread's Pi is still stopping. Open it again in a moment.");
    this.refresh();
    const thread = this.thread(threadId);
    const noFolder = thread.cwd === "";
    const cwd = noFolder ? this.options.conversationsDir : thread.cwd;
    if (noFolder) mkdirSync(cwd, { recursive: true });
    else if (!isDir(cwd)) throw new HostError(`The folder of that thread is gone: ${cwd}`);
    this.hold(threadId);

    const sealed = (): string[] => {
      const now = this.data.threads.find((t) => t.id === threadId);
      return now ? this.sealedFolders(now) : [];
    };
    const reader = this.options.makeReader?.(cwd, sealed) ?? null;
    const host = this.options.makeHost({
      threadId,
      threadTool: (request) => this.runThreadTool(threadId, request),
      projectDir: cwd,
      noFolder,
      // All threads' lists in one folder, which every gate seals: a thread's commands cannot rewrite another thread's list.
      foldersFile: join(this.options.foldersDir, `${threadId}.json`),
      // The thread, not the session, owns the list: whichever session the thread has gets the thread's folders.
      folderStore: { load: () => this.hostFolders(threadId), save: (_session, folders, readOnly) => this.onHostFolders(threadId, folders, readOnly) },
      readOnlyFolders: (folders) => this.readOnlyFolders(threadId, folders),
      sealedFolders: () => {
        const list = sealed();
        const told = this.live.get(threadId);
        if (told) told.sealedKey = JSON.stringify(list);
        return list;
      },
      onFolders: (folders) => reader?.setFolders(folders),
      memory: () => this.memoryPaths(threadId),
      sessionFile: () => this.data.threads.find((t) => t.id === threadId)?.sessionFile,
      // The prompt being sent is your next message: one more than the conversation holds now.
      intentNote: () => formatIntentNote(this.data.threads.find((t) => t.id === threadId)?.intent, this.turnOf(threadId) + 1),
      onIntent: (call) => this.onIntentCall(threadId, call),
    });
    const entry: Live = { host, reader, started: Promise.resolve(), unsubscribe: () => undefined, activity: "starting", viewers: 0, leftAt: Date.now(), sealedKey: "[]", lastViewed: ++this.clock };
    this.live.set(threadId, entry);
    const { unsubscribe } = host.subscribe((msg) => {
      if (msg.kind !== "action" || this.live.get(threadId) !== entry) return;
      if (msg.action.type === "pi_event") this.watchForDrift(threadId, msg.action.event);
      try {
        this.trackRun(threadId, entry, msg.action);
      } catch (err) {
        console.error("[thread-hub] could not keep the run's receipt:", err); // the receipt is bookkeeping: the conversation goes on
      }
      this.onHostAction(threadId, entry, msg.action.type);
    });
    entry.unsubscribe = unsubscribe;
    // Pi starts a new session when the one it is told to resume is not there. For a thread that was used, say so:
    // an empty conversation under the old title would look as if everything said in it was gone for good.
    const lost = thread.used && thread.sessionFile !== undefined && !existsSync(thread.sessionFile) ? thread.sessionFile : null;
    entry.started = host.start().then(() => {
      if (lost !== null && host.getState().agent.phase === "ready") host.notice("warning", `The session file of this thread was not found (${lost}), so this is a new, empty session. If the file comes back, it appears as a thread of its own.`);
    });
    this.emit();
    return entry;
  }

  /** Something happened in a thread's conversation: keep the hub's few facts about it up to date. */
  private onHostAction(threadId: string, entry: Live, actionType: string): void {
    const state = entry.host.getState();
    const stored = this.data.threads.find((t) => t.id === threadId);
    if (!stored) return;
    // Pi names the session file when it is ready; a thread that had none learns it here.
    if (actionType === "agent_status" && state.agent.phase === "ready" && state.session) {
      const { sessionFile, sessionId } = state.session;
      if (sessionFile !== stored.sessionFile || sessionId !== stored.sessionId) {
        this.update(threadId, (thread) => {
          if (sessionFile !== undefined) thread.sessionFile = sessionFile;
          else delete thread.sessionFile;
          thread.sessionId = sessionId;
        });
      }
    }
    // A thread still called "New thread" takes its name from the first thing asked in it.
    if (stored.titleAuto && stored.title === DEFAULT_THREAD_TITLE && actionType === "pi_event") {
      const first = state.timeline.find((item) => item.kind === "user");
      const title = first?.kind === "user" ? titleFromMessage(first.text).slice(0, MAX_TITLE_CHARS) : "";
      if (title !== "") this.update(threadId, (thread) => void (thread.title = title));
    }
    const activity = activityOf(state);
    if (activity === entry.activity) return;
    const was = entry.activity;
    entry.activity = activity;
    if (activity === "working") {
      this.update(threadId, (thread) => {
        const now = this.now().toISOString();
        thread.lastActive = now;
        thread.used = true;
        // A new turn began, most often because you answered: what Pi said before has been seen.
        if (waitsForReview(thread)) thread.reviewedAt = now;
      });
    } else if ((activity === "idle" || activity === "crashed") && (was === "working" || was === "needs-you")) {
      // A turn ended. It joins the end of the review queue, unless a page is showing the thread: then you saw it end.
      this.update(threadId, (thread) => {
        const now = this.now().toISOString();
        thread.turnEndedAt = now;
        thread.queuedAt = now;
        if (entry.viewers > 0) thread.reviewedAt = now;
      });
    } else this.emit();
  }

  // ---- outcomes: receipts, the outcome card, lessons, evaluations, the workflow ---------------

  private outcomes(): OutcomeStore {
    return (this.outcomeStore ??= new OutcomeStore(join(this.options.stateDir, "outcomes")));
  }

  /**
   * Keep a receipt of each run from what the conversation reports: opened when a run starts, counted as
   * questions, retries and failed tools happen, closed when Pi settles or stops. Tokens and the cost estimate
   * are what the session's totals grew by; when Pi had not reported totals, they stay unknown rather than zero.
   */
  private trackRun(threadId: string, entry: Live, action: AppAction): void {
    const state = entry.host.getState();
    const totals = () => ({ tokens: state.usage?.tokens.total ?? null, cost: state.usage?.cost ?? null });
    const busy = state.agent.phase === "ready" && state.run.phase !== "idle";
    const run = entry.run;
    if (run) {
      if (action.type === "permission_requested") run.permissions++;
      else if (action.type === "pi_event" && action.event.type === "auto_retry_start") run.retries++;
      else if (action.type === "pi_event" && action.event.type === "tool_execution_end" && action.event.isError) run.failedTools++;
    }
    if (!run && busy) {
      const { tokens, cost } = totals();
      const model = state.session?.model;
      const opened: OpenRun = { id: newId(), startedMs: this.now().getTime(), baseTokens: tokens, baseCost: cost, permissions: 0, retries: 0, failedTools: 0 };
      entry.run = opened;
      entry.lastRun = undefined;
      this.receiptsChecked.add(threadId);
      this.outcomes().mutate(threadId, (record) => {
        interruptRunning(record); // one run at a time: any other still "running" was cut short by a server that died
        record.receipts.push({ id: opened.id, started: new Date(opened.startedMs).toISOString(), ended: null, elapsedMs: null, model: model ? `${model.provider}/${model.id}` : "unknown", thinking: state.session?.thinkingLevel ?? "unknown", tokens: null, estimatedCost: null, permissions: 0, retries: 0, failedTools: 0, result: "running", feedback: "unreviewed", note: "" });
        if (record.receipts.length > MAX_RECEIPTS) record.receipts.splice(0, record.receipts.length - MAX_RECEIPTS);
      });
      this.emitOutcome(threadId);
      return;
    }
    if (run && !busy) {
      this.closeRun(threadId, entry, state.agent.phase !== "ready" ? "interrupted" : state.run.phase === "idle" && state.run.lastAborted ? "aborted" : "settled");
      return;
    }
    // Pi reports the session's totals just after a run ends: they belong to that run.
    if (!run && action.type === "session_usage" && entry.lastRun) {
      const last = entry.lastRun;
      this.outcomes().mutate(threadId, (record) => {
        const receipt = record.receipts.find((r) => r.id === last.id);
        if (receipt) Object.assign(receipt, usageGrowth(last, totals()));
      });
      this.emitOutcome(threadId);
    }
  }

  /** Write the end of the run going on in a thread, if one is, into its receipt. */
  private closeRun(threadId: string, entry: Live, result: RunReceipt["result"]): void {
    const run = entry.run;
    if (!run) return;
    const state = entry.host.getState();
    entry.run = undefined;
    entry.lastRun = { id: run.id, baseTokens: run.baseTokens, baseCost: run.baseCost };
    const end = this.now().getTime();
    this.outcomes().mutate(threadId, (record) => {
      const receipt = record.receipts.find((r) => r.id === run.id);
      if (!receipt) return;
      Object.assign(receipt, { ended: new Date(end).toISOString(), elapsedMs: Math.max(0, end - run.startedMs), permissions: run.permissions, retries: run.retries, failedTools: run.failedTools, result }, usageGrowth(run, { tokens: state.usage?.tokens.total ?? null, cost: state.usage?.cost ?? null }));
    });
    this.emitOutcome(threadId);
  }

  /**
   * A thread's Pi is about to be stopped by this server and the hub will not hear how its run ends: the run
   * going on, if any, is written down as interrupted. Left "running", it could never be reviewed or scored.
   */
  private interruptRun(threadId: string, entry: Live): void {
    try {
      this.closeRun(threadId, entry, "interrupted");
    } catch (err) {
      console.error("[thread-hub] could not close a run's receipt:", err);
    }
  }

  /**
   * A thread's outcome record. The first time it is read, receipts that say "running" although no run is going
   * on (the server was killed mid-run) are closed as interrupted.
   */
  private readOutcome(threadId: string): OutcomeRecord {
    const record = this.outcomes().read(threadId);
    if (this.receiptsChecked.has(threadId) || !record.receipts.some((receipt) => receipt.result === "running")) return record;
    // A run going on here, or in another window that has the thread open, is running.
    if (this.live.get(threadId)?.run !== undefined || this.heldElsewhere(threadId)) return record;
    this.receiptsChecked.add(threadId);
    try {
      return this.outcomes().mutate(threadId, (stored) => void interruptRunning(stored));
    } catch (err) {
      console.error("[thread-hub] could not close a run's receipt:", err);
      return record;
    }
  }

  /** Tell the pages a thread's outcome record changed (they ask for it again). */
  private emitOutcome(threadId: string): void {
    for (const listener of this.outcomeListeners) {
      try {
        listener(threadId);
      } catch (err) {
        console.error("[thread-hub] outcome listener threw:", err);
      }
    }
  }

  /** Be told when a thread's outcome record changes. */
  onOutcome(listener: (threadId: string) => void): () => void {
    this.outcomeListeners.add(listener);
    return () => this.outcomeListeners.delete(listener);
  }

  /** The threads whose memory is in the same knowledge base project as this one, this one first. */
  private projectThreads(threadId: string): StoredThread[] {
    const thread = this.thread(threadId);
    const project = this.kbProjectOf(thread);
    // Conversations that belong to no project share nothing with one another.
    if (project === NO_FOLDER_PROJECT) return [thread];
    return [thread, ...this.data.threads.filter((t) => t.id !== threadId && !t.archived && this.kbProjectOf(t) === project)];
  }

  outcome(threadId: string): OutcomeAnswer {
    this.refresh();
    const records = this.projectThreads(threadId).map((t) => this.readOutcome(t.id));
    const own = records[0]!;
    return { threadId, own, projectLessons: records.flatMap((r) => r.lessons), projectCases: records.flatMap((r) => r.cases), projectResults: records.flatMap((r) => r.results) };
  }

  /** An edit by the owner, from the page. */
  editOutcome(threadId: string, edit: OutcomeEdit): void {
    const project = this.outcome(threadId);
    try {
      this.outcomes().mutate(threadId, (record) => editOutcome(record, edit, { threadId, now: this.now().toISOString(), newId: newId(), cases: project.projectCases, lessons: project.projectLessons }));
    } catch (err) {
      if (err instanceof OutcomeError) throw new HostError(err.message);
      throw err;
    }
    this.emitOutcome(threadId);
  }

  private idleHost(threadId: string): AgentHost {
    const host = this.live.get(threadId)?.host;
    if (!host || host.getState().agent.phase !== "ready") throw new HostError("The agent is not running.");
    if (host.getState().run.phase !== "idle") throw new HostError("Pi is working. Ask again when it is done.");
    return host;
  }

  /** Ask Pi for the workflow's current stage, and only that one. The stage then waits for the owner's review. */
  async runWorkflowStage(threadId: string): Promise<void> {
    const host = this.idleHost(threadId);
    const answer = this.outcome(threadId);
    let prompt: string;
    try {
      prompt = workflowPrompt(answer.own, answer.projectLessons);
    } catch (err) {
      throw new HostError(err instanceof Error ? err.message : String(err));
    }
    this.prepareForPrompt(threadId);
    await host.prompt(prompt);
    this.outcomes().mutate(threadId, (record) => {
      if (record.workflow?.state === "ready") markStageRun(record);
    });
    this.emitOutcome(threadId);
  }

  /** Ask Pi an evaluation case's prompt, word for word, in this thread. The owner scores the run afterwards. */
  async runEvalCase(threadId: string, caseId: string): Promise<void> {
    const host = this.idleHost(threadId);
    const found = this.outcome(threadId).projectCases.find((c) => c.id === caseId);
    if (!found) throw new HostError("That evaluation case is not in this project any more.");
    this.prepareForPrompt(threadId);
    await host.prompt(found.prompt);
  }

  /** Give Pi the project's approved lessons, as notes, in a message the owner sees. */
  async briefLessons(threadId: string): Promise<void> {
    const host = this.idleHost(threadId);
    const notes = approvedLessons(this.outcome(threadId).projectLessons);
    if (notes === "") throw new HostError("No lessons are approved for this project yet.");
    this.prepareForPrompt(threadId);
    await host.prompt(`${notes}\n\nKeep these in mind in this thread. Reply with one line, and do nothing else now.`);
  }

  /** You have seen what Pi did in a thread: it leaves the review queue. */
  markReviewed(id: string): void {
    this.thread(id);
    this.update(id, (thread) => {
      // Never before the time it joined the queue, even if the clock has since gone back.
      const now = this.now();
      const queued = thread.queuedAt === undefined ? 0 : Date.parse(thread.queuedAt);
      thread.reviewedAt = new Date(Math.max(now.getTime(), queued)).toISOString();
    });
  }

  /** A thread waiting for review goes to the back of the queue. */
  reviewLater(id: string): void {
    const thread = this.thread(id);
    if (!waitsForReview(thread)) throw new HostError("That thread is not waiting for review.");
    this.update(id, (t) => void (t.queuedAt = this.now().toISOString()));
  }

  /**
   * Stop Pi for threads nobody is looking at and that are doing nothing, oldest first, until few enough are running.
   * "Doing nothing" is asked of the host too (`isBusy`): a prompt Pi has not acknowledged yet does not show in the
   * activity, and messages waiting in a thread's queue are kept by its host only, so they would be lost with it.
   */
  private evict(): void {
    const max = this.options.maxLive ?? DEFAULT_MAX_LIVE;
    if (this.live.size <= max) return;
    const now = Date.now();
    const grace = this.options.graceAfterLeavingMs ?? GRACE_AFTER_LEAVING_MS;
    const idle = [...this.live.entries()]
      .filter(([, entry]) => entry.viewers === 0 && now - entry.leftAt >= grace && (entry.activity === "idle" || entry.activity === "crashed" || entry.activity === "asleep") && !entry.host.isBusy())
      .sort(([, a], [, b]) => a.lastViewed - b.lastViewed);
    for (const [id] of idle) {
      if (this.live.size <= max) break;
      void this.sleep(id);
    }
  }

  private async sleep(threadId: string): Promise<void> {
    const entry = this.live.get(threadId);
    if (!entry) return;
    this.live.delete(threadId);
    this.interruptRun(threadId, entry);
    entry.unsubscribe();
    // `host.stop()` resolves when the thread's Pi is gone, however long it takes to leave.
    const gone = Promise.allSettled([entry.host.stop(), entry.reader?.stop()]);
    this.stopping.set(threadId, gone);
    this.emit();
    await gone;
    if (this.stopping.get(threadId) === gone) {
      this.stopping.delete(threadId);
      this.release(threadId); // only now may another window open it
    }
  }

  /** Stop every thread's Pi. Resolves when all of them are gone. */
  async stop(): Promise<void> {
    this.stopped = true;
    const entries = [...this.live.entries()];
    this.live.clear();
    for (const [threadId, entry] of entries) {
      this.interruptRun(threadId, entry);
      entry.unsubscribe();
    }
    await Promise.allSettled([...entries.flatMap(([, entry]) => [entry.host.stop(), entry.reader?.stop()]), ...this.stopping.values()]);
    this.releaseLocks();
  }

  // ---- a thread's folders, as its host and its gate see them -------------------------

  /** An added folder as the gate will know it: its real path, or null when it is gone or may not be added. */
  private static realFolder(path: string): string | null {
    const checked = checkFolder(path);
    return checked.ok ? checked.real : null;
  }

  /** The thread's places in the knowledge base that are there now. */
  private memoryPaths(threadId: string): MemoryPaths {
    const thread = this.data.threads.find((t) => t.id === threadId);
    const folders = thread ? this.kbFolders(thread) : [];
    const work = folders.find((folder) => folder.role === "work")?.path;
    const notes = folders.find((folder) => folder.role === "notes")?.path;
    return { ...(work !== undefined ? { work } : {}), ...(notes !== undefined ? { notes } : {}) };
  }

  /** What the thread's session may use besides Pi's working folder: real paths. */
  private hostFolders(threadId: string): string[] {
    const thread = this.data.threads.find((t) => t.id === threadId);
    if (!thread) return [];
    const extras = thread.extras.flatMap((extra) => ThreadHub.realFolder(extra.path) ?? []);
    // The knowledge base folders first: the gate reads only so many, and the thread's memory must be among them.
    // New folders are refused before the list can grow past that (`maxExtras`); the cut is for lists from before.
    return [...new Set([...this.kbFolders(thread).map((folder) => folder.path), ...extras])].slice(0, MAX_FOLDERS);
  }

  /**
   * Which of `folders` Pi may only read. Decided the safe way round: a folder
   * is writable only if the thread says so by name; anything else, and every
   * folder of a thread this hub does not know (any more), is read-only. A
   * mismatch of spelling then closes a folder; it cannot open one.
   */
  private readOnlyFolders(threadId: string, folders: readonly string[]): string[] {
    const thread = this.data.threads.find((t) => t.id === threadId && !t.archived);
    if (!thread) return [...folders];
    const writable = new Set([...thread.extras.filter((e) => e.access === "write").flatMap((e) => ThreadHub.realFolder(e.path) ?? []), ...this.kbFolders(thread).filter((f) => f.access === "write").map((f) => f.path)]);
    return folders.filter((folder) => !writable.has(folder));
  }

  /**
   * How many folders can be added to a thread. The gate reads `MAX_FOLDERS` in all, and the thread's knowledge
   * base folders (its project's notes, its own work folder) must be among them, also when they are made later.
   */
  private maxExtras(thread: StoredThread): number {
    return Math.min(MAX_THREAD_FOLDERS, MAX_FOLDERS - (this.kbProjectOf(thread) === NO_FOLDER_PROJECT ? 1 : 2));
  }

  private tooManyFolders(thread: StoredThread): HostError {
    return new HostError(`A thread can have at most ${this.maxExtras(thread)} added folders. Remove one under Folders in play first.`);
  }

  /** The host's list changed because a folder was added or removed in the header. Throws, before anything is kept, when a folder too many was added. */
  private onHostFolders(threadId: string, folders: readonly string[], readOnly: readonly string[] = []): void {
    const before = this.data.threads.find((t) => t.id === threadId);
    if (before) {
      const kb = new Set(this.kbFolders(before).map((folder) => folder.path));
      const extras = folders.filter((path) => !kb.has(path)).length;
      if (extras > before.extras.length && extras > this.maxExtras(before)) throw this.tooManyFolders(before);
    }
    this.update(threadId, (thread) => {
      const kb = new Set(this.kbFolders(thread).map((folder) => folder.path));
      // Nothing in the knowledge base becomes a folder "you added" by this route. Its folders are given by the
      // thread's memory, and one that was gone for a moment when this ran would otherwise come back writable.
      const kbRoot = real(this.options.kbRoot);
      const inKb = (path: string) => path === kbRoot || path.startsWith(kbRoot + sep);
      // Kept folders are stored by their real path from here on, with the access they had.
      const kept = thread.extras.flatMap((extra): StoredFolder[] => {
        const actual = ThreadHub.realFolder(extra.path);
        return actual !== null && folders.includes(actual) ? [{ ...extra, path: actual }] : [];
      });
      // A folder added from the header is one Pi may change, as before threads existed; one the user allowed for reading only is not.
      const added = folders.filter((path) => !kb.has(path) && !inKb(path) && !kept.some((extra) => extra.path === path)).map((path): StoredFolder => ({ path, access: readOnly.includes(path) ? "read" : "write" }));
      thread.extras = [...kept, ...added];
    });
    if (this.fileUnderFolder(threadId)) {
      // Not now: the host is in the middle of changing its list.
      queueMicrotask(() => {
        try {
          this.syncFolders(threadId);
        } catch (err) {
          console.error("[thread-hub] could not bring a thread's folders up to date:", err); // the next prompt tries again
        }
      });
    }
  }

  /**
   * A thread that began without a folder and was then given one belongs with
   * that folder: it moves to the folder's workspace (made if there is none),
   * so the sidebar lists it under the folder's name, and its memory goes to
   * that workspace's project. Its memory stays where it is when you chose the
   * place, or when something was already saved there. Returns whether it moved.
   */
  private fileUnderFolder(threadId: string): boolean {
    const thread = this.data.threads.find((t) => t.id === threadId && !t.archived);
    if (!thread || thread.workspaceId !== NO_FOLDER_WORKSPACE) return false;
    const folder = thread.extras.map((extra) => ThreadHub.realFolder(extra.path)).find((path) => path !== null);
    if (folder === undefined || folder === null) return false;
    let workspaceId: string;
    try {
      workspaceId = this.workspaceForFolder(folder);
    } catch {
      return false; // no room for another workspace: the thread stays where it is
    }
    const current = this.data.threads.find((t) => t.id === threadId);
    if (!current) return false;
    const fresh = current.kbProject === undefined && this.dropEmptyWorkDir(current);
    this.update(threadId, (t) => {
      t.workspaceId = workspaceId;
      if (fresh) delete t.topic; // a work folder is named again, in the workspace's project, when it is next needed
      else if (t.kbProject === undefined) t.kbProject = NO_FOLDER_PROJECT; // what it saved is there
    });
    return true;
  }

  /** Remove the thread's work folder if nothing is in it. False when something is: the thread's memory then stays where it is. */
  private dropEmptyWorkDir(thread: StoredThread): boolean {
    const dir = this.workDirOf(thread);
    if (dir === null || !isDir(dir)) return true;
    if (!this.insideKb(dir)) return false;
    // Another thread keeps its memory there: the folder is not this thread's to remove, empty or not.
    const project = this.kbProjectOf(thread);
    if (this.data.threads.some((t) => t.id !== thread.id && !t.archived && t.topic === thread.topic && this.kbProjectOf(t) === project)) return false;
    try {
      rmdirSync(dir); // fails unless the folder is empty
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Make the running Pi's folder list the thread's. They part ways when a
   * knowledge base folder appears or goes after Pi started (the work folder is
   * made on first use, and anyone may make or remove it by hand). Called
   * before every prompt, so what the header shows is what the gate allows.
   */
  syncFolders(threadId: string): void {
    const entry = this.live.get(threadId);
    const host = entry?.host;
    if (!entry || !host || host.getState().agent.phase !== "ready") return;
    // Compared the way the host keeps them: real paths of folders that are there.
    const wanted = this.hostFolders(threadId);
    const has = host.getState().folders;
    // Also when only a `traces` folder appeared or went inside them: the gate must hear of that too.
    const thread = this.data.threads.find((t) => t.id === threadId);
    const sealed = JSON.stringify(thread ? this.sealedFolders(thread) : []);
    if (wanted.length !== has.length || wanted.some((folder) => !has.includes(folder)) || sealed !== entry.sealedKey) host.reloadFolders();
  }

  /**
   * The user answered yes to the gate's question: let the thread use `path` with `access`. A folder the thread
   * already has keeps the wider access of the two. Its running Pi's list is brought up to date before this returns,
   * so the gate, judging the same call again, sees the folder.
   */
  grantFolder(threadId: string, path: string, access: FolderAccess): void {
    this.refresh();
    const thread = this.thread(threadId);
    const folder = this.checkedFolder(path);
    this.notKnowledgeBase(folder);
    if (thread.cwd !== "" && (folder === thread.cwd || folder.startsWith(thread.cwd + sep))) throw new HostError("That folder is inside the thread's working folder, which Pi can already use.");
    const known = thread.extras.find((extra) => ThreadHub.realFolder(extra.path) === folder);
    // Refused here, in words: one folder more than the gate reads would be shown in the header and not be usable.
    if (!known && thread.extras.length >= this.maxExtras(thread)) throw this.tooManyFolders(thread);
    this.update(threadId, (t) => {
      const extra = t.extras.find((e) => ThreadHub.realFolder(e.path) === folder);
      if (extra) {
        if (access === "write") extra.access = "write";
      } else t.extras.push({ path: folder, access });
    });
    this.fileUnderFolder(threadId);
    this.live.get(threadId)?.host.reloadFolders();
  }

  /** Take an added folder off the thread. Its files are not touched. */
  removeFolder(threadId: string, path: string): void {
    const thread = this.thread(threadId);
    const named = (extra: StoredFolder) => extra.path === path || ThreadHub.realFolder(extra.path) === path;
    if (!thread.extras.some(named)) throw new HostError("That folder is not one of the thread's added folders.");
    this.update(threadId, (t) => void (t.extras = t.extras.filter((extra) => !named(extra))));
    this.live.get(threadId)?.host.reloadFolders();
  }

  setFolderAccess(threadId: string, path: string, access: FolderAccess): void {
    const thread = this.thread(threadId);
    if (!thread.extras.some((extra) => extra.path === path)) throw new HostError("That folder is not one of the thread's added folders.");
    this.update(threadId, (t) => {
      const extra = t.extras.find((e) => e.path === path);
      if (extra) extra.access = access;
    });
    this.live.get(threadId)?.host.reloadFolders();
  }

  // ---- workspaces -------------------------------------------------------------------

  private addWorkspace(name: string, folders: readonly string[]): string {
    this.refresh();
    if (this.data.workspaces.length >= MAX_WORKSPACES) throw new HostError(`There can be at most ${MAX_WORKSPACES} projects.`);
    for (const folder of folders) this.notKnowledgeBase(folder);
    const title = name.replace(/\s+/g, " ").trim().slice(0, MAX_TITLE_CHARS) || "Project"; // on one line, wherever it is shown or written
    // A name with no Latin letter or digit has no slug: it gets a neutral one, told apart by number like any other.
    const base = slugify(title, "project");
    let id = base === NO_FOLDER_WORKSPACE ? `${base}-1` : base;
    for (let n = 2; this.data.workspaces.some((w) => w.id === id); n++) id = `${base}-${n}`;
    // The knowledge base project of the same name, if there is one; else one is named after the project. Never
    // one that another project here already has: two projects that happen to share a name (two folders called
    // "web") would read each other's notes and keep their work in one place.
    const kbBase = base === NO_FOLDER_PROJECT || base === "traces" ? `${base}-project` : base;
    let kbProject = kbBase;
    for (let n = 2; this.data.workspaces.some((w) => w.kbProject === kbProject); n++) kbProject = `${kbBase}-${n}`;
    this.change((data) => void data.workspaces.push({ id, name: title, folders: [...new Set(folders)], kbProject }));
    return id;
  }

  private checkedFolder(path: string): string {
    const checked = checkFolder(path);
    if (!checked.ok) throw new HostError(checked.problem);
    return checked.real;
  }

  createWorkspace(name: string, folders: readonly string[] = []): string {
    if (name.trim() === "") throw new HostError("A project needs a name.");
    const id = this.addWorkspace(name, folders.map((folder) => this.checkedFolder(folder)));
    void this.importSessions(id).catch(() => undefined);
    return id;
  }

  /**
   * "New project" from the folder dialog: a new workspace for one folder, named after it. It is made even when
   * another workspace links the folder too (a folder may serve several projects), so the sidebar always shows
   * the project that was asked for. Only the same project picked again (that folder first, that name) is refused.
   */
  createWorkspaceFromFolder(path: string): string {
    const folder = this.checkedFolder(path);
    this.refresh();
    const name = basename(folder) || "Project";
    if (this.data.workspaces.some((w) => w.folders[0] === folder && w.name === name)) throw new HostError(`${name} is already a project in the sidebar.`);
    const id = this.addWorkspace(name, [folder]);
    void this.importSessions(id).catch(() => undefined);
    return id;
  }

  renameWorkspace(id: string, name: string): void {
    if (!this.workspace(id)) throw new HostError("That project is not in the list any more.");
    if (name.trim() === "") throw new HostError("A project needs a name.");
    this.change((data) => {
      const workspace = data.workspaces.find((w) => w.id === id);
      if (workspace) workspace.name = name.trim().slice(0, MAX_TITLE_CHARS);
    });
  }

  addWorkspaceFolder(id: string, path: string): void {
    if (!this.workspace(id)) throw new HostError("That project is not in the list any more.");
    const folder = this.checkedFolder(path);
    this.notKnowledgeBase(folder);
    this.change((data) => {
      const workspace = data.workspaces.find((w) => w.id === id);
      if (workspace && !workspace.folders.includes(folder)) workspace.folders.push(folder);
    });
    // Also when it was linked already: linking it again is how a thread that missed it gets it.
    this.shareWorkspaceFolder(id, folder);
    void this.importSessions(id).catch(() => undefined);
  }

  /**
   * Give a folder just linked to a project to the project's threads that do
   * not have it, so a thread started before the link can use it too. Pi may
   * change files in it, since that is what it was linked for; the thread's
   * header can make it read-only. A thread that works in a worktree of it is
   * left alone: its changes belong on its branch, not in the checkout. A
   * running thread is told at once; any other picks it up when it starts.
   */
  private shareWorkspaceFolder(workspaceId: string, folder: string): void {
    const missing = (thread: StoredThread) =>
      thread.workspaceId === workspaceId &&
      thread.extras.length < this.maxExtras(thread) &&
      !(thread.cwd !== "" && ThreadHub.realFolder(thread.cwd) === folder) &&
      thread.worktree?.repo !== folder &&
      !thread.extras.some((extra) => extra.worktree?.repo === folder || ThreadHub.realFolder(extra.path) === folder || extra.path === folder);
    const given = this.data.threads.filter(missing).map((thread) => thread.id);
    if (given.length === 0) return;
    this.change((data) => {
      for (const thread of data.threads) if (given.includes(thread.id) && missing(thread)) thread.extras.push({ path: folder, access: "write" });
    });
    for (const threadId of given) {
      try {
        this.syncFolders(threadId);
      } catch (err) {
        console.error("[thread-hub] could not give a thread a newly linked folder:", err); // it gets it when it next starts
      }
    }
  }

  /** Take a folder off a workspace's list. Threads that use it keep it. */
  removeWorkspaceFolder(id: string, path: string): void {
    this.change((data) => {
      const workspace = data.workspaces.find((w) => w.id === id);
      if (workspace) workspace.folders = workspace.folders.filter((folder) => folder !== path);
    });
  }

  /** Forget a workspace and its threads. Sessions, folders, worktrees and artifacts are all left where they are. */
  removeWorkspace(id: string): void {
    this.refresh();
    if (!this.workspace(id)) return;
    const busy = this.data.threads.some((thread) => thread.workspaceId === id && this.live.has(thread.id));
    if (busy) throw new HostError("A thread of that project is open. Close it by opening a thread of another project, then try again.");
    const elsewhere = this.heldElsewhereAmong();
    if (this.data.threads.some((thread) => thread.workspaceId === id && elsewhere.has(thread.id))) throw new HostError("A thread of that project is open in another Pi Desk window. Close it there, then try again.");
    this.change((data) => {
      data.workspaces = data.workspaces.filter((w) => w.id !== id);
      data.threads = data.threads.filter((thread) => thread.workspaceId !== id);
    });
  }

  /** What a folder of a workspace can be to a new thread. The page may only ask about folders a workspace lists. */
  async folderFacts(path: string): Promise<FolderFacts> {
    if (!this.data.workspaces.some((workspace) => workspace.folders.includes(path))) throw new HostError("That folder is not in a project.");
    return folderFacts(path);
  }

  // ---- threads ----------------------------------------------------------------------

  private addThread(fields: Pick<StoredThread, "workspaceId" | "title" | "cwd" | "extras"> & Partial<StoredThread>): string {
    const id = fields.id ?? newId();
    const when = this.now().toISOString();
    this.change((data) => void data.threads.push({ created: when, lastActive: when, ...fields, id }));
    return id;
  }

  /** A name for a thread's work folder that nobody has: `wanted`, or `wanted-2`, and so on. */
  private uniqueTopic(kbProject: string, wanted: string, exceptThread?: string): string {
    const taken = new Set(this.data.threads.filter((t) => t.id !== exceptThread && t.topic !== undefined && this.kbProjectOf(t) === kbProject).map((t) => t.topic));
    // Not a name another thread has, and not a work folder that is already there: that one is somebody's.
    // (Its topic settled, a thread keeps its folder; this is only asked when a topic is first given.)
    const free = (topic: string) => topic !== "traces" && !this.reserved.has(`${kbProject}/${topic}`) && !taken.has(topic) && !isDir(workDir(this.options.kbRoot, kbProject, topic));
    let topic = wanted;
    for (let n = 2; !free(topic); n++) topic = `${wanted}-${n}`;
    return topic;
  }

  /**
   * Make a thread. Each folder is one of the workspace's; a folder with a
   * `branch` gets a worktree of its own on that branch. The first folder with
   * write access becomes Pi's working folder. `memory` is where its memory
   * goes in the knowledge base; without it, the project named after the
   * working folder if there is one, else the workspace's, and a new work folder.
   */
  async createThread(request: { workspaceId: string; title: string; folders: readonly NewThreadFolder[]; memory?: MemoryChoice }, how: { titleByPi?: boolean } = {}): Promise<string> {
    this.refresh();
    const workspace = request.workspaceId === NO_FOLDER_WORKSPACE ? null : this.workspace(request.workspaceId);
    if (workspace === undefined) throw new HostError("That project is not in the list any more.");
    if (request.folders.length > MAX_THREAD_FOLDERS) throw new HostError(`A thread can have at most ${MAX_THREAD_FOLDERS} folders.`);
    if (new Set(request.folders.map((f) => f.path)).size !== request.folders.length) throw new HostError("A folder was chosen twice.");
    for (const folder of request.folders) {
      if (!workspace?.folders.includes(folder.path)) throw new HostError(`${folder.path} is not one of the project's folders.`);
      this.notKnowledgeBase(folder.path); // a project may list it from before this was refused
      if (!isDir(folder.path)) throw new HostError(`${folder.path} is gone. Unlink it from the project with ⋯ in the sidebar.`);
      if (folder.branch !== undefined && folder.access !== "write") throw new HostError("A worktree is for changing files; a folder that is only read is used as it is.");
    }
    const title = request.title.replace(/\s+/g, " ").trim().slice(0, MAX_TITLE_CHARS);
    const id = newId();
    const inherited = workspace?.kbProject ?? NO_FOLDER_PROJECT;
    const working = request.folders.find((folder) => folder.access === "write")?.path;
    // The project named after the working folder, but not one that is another project's here: its notes are not this thread's to read.
    const free = (project: string) => this.hasProject(project) && !this.data.workspaces.some((w) => w.id !== request.workspaceId && w.kbProject === project);
    const kbProject = request.memory ? this.checkedMemory(request.memory).project : defaultMemoryProject(inherited, working, free);
    // A work folder you chose is used as it is, also when another thread uses it; a new one is never somebody else's.
    // A title Pi wrote is part of the conversation and names no folder: such a thread gets a plain name when it first needs one (`ensureWorkDir`).
    const topic = request.memory?.topic ?? (title === "" || how.titleByPi ? undefined : this.uniqueTopic(kbProject, slugify(title)));
    const promise = topic === undefined || request.memory?.topic !== undefined ? null : `${kbProject}/${topic}`;
    if (promise !== null) this.reserved.add(promise);
    try {
      // A project you chose is kept by name, also when it is the workspace's: it is then never changed for you.
      return await this.makeThread(request, id, title, topic, request.memory || kbProject !== inherited ? kbProject : undefined, how.titleByPi === true);
    } finally {
      if (promise !== null) this.reserved.delete(promise);
    }
  }

  private async makeThread(request: { workspaceId: string; title: string; folders: readonly NewThreadFolder[] }, id: string, title: string, topic: string | undefined, kbProject: string | undefined, titleByPi: boolean): Promise<string> {
    const made: string[] = [];
    const folders: StoredFolder[] = [];
    try {
      for (const folder of request.folders) {
        if (folder.branch === undefined) {
          folders.push({ path: folder.path, access: folder.access });
          continue;
        }
        const facts = await folderFacts(folder.path);
        if (!facts.repo) throw new HostError(`${folderName(folder.path)}: ${facts.worktreeProblem ?? "a worktree cannot be made of it."}`);
        const target = worktreePath(folder.path, topic ?? `thread-${id}`);
        // A worktree left by an earlier try at this thread that failed half way (it is on the branch asked for,
        // and no thread has it) is the one that would be made now: it is used. Without this the thread could
        // not be made again under its title, since the folder is there and its branch is checked out in it.
        const left = existsSync(target) && !this.data.threads.some((t) => [t.cwd, ...t.extras.map((e) => e.path)].some((used) => real(used) === real(target))) ? await folderFacts(target) : null;
        if (left?.repo && left.branch === folder.branch) {
          folders.push({ path: real(target), access: "write", worktree: { repo: folder.path, branch: folder.branch } });
          continue;
        }
        const path = await addWorktree(folder.path, target, folder.branch);
        made.push(path);
        folders.push({ path, access: "write", worktree: { repo: folder.path, branch: folder.branch } });
      }
    } catch (err) {
      const left = made.length > 0 ? ` A worktree that was already made was left in place: ${made.join(", ")}.` : "";
      if (err instanceof WorktreeError || err instanceof HostError) throw new HostError(`${err.message}${left}`);
      throw err;
    }
    const primary = folders.find((folder) => folder.access === "write");
    return this.addThread({
      id,
      workspaceId: request.workspaceId,
      title: title === "" ? DEFAULT_THREAD_TITLE : title,
      ...(title === "" || titleByPi ? { titleAuto: true } : {}),
      ...(kbProject !== undefined ? { kbProject } : {}),
      ...(topic !== undefined ? { topic } : {}),
      cwd: primary?.path ?? "",
      ...(primary?.worktree ? { worktree: primary.worktree } : {}),
      extras: folders.filter((folder) => folder !== primary),
    });
  }

  /** Model-facing operations: existing projects only; never inherit the source's folders or grants. */
  async runThreadTool(sourceId: string, input: ThreadToolRequest): Promise<unknown> {
    const request = parseThreadToolRequest(input);
    if (!request) throw new HostError("Invalid thread operation.");
    if (this.stopped) throw new HostError("Pi Desk is shutting down.");
    this.refresh();
    this.thread(sourceId);
    if (request.action === "list") {
      const projects: Array<{ id: string; name: string; folders: string[] }> = [];
      let bytes = 0;
      for (const { id, name, folders } of this.data.workspaces.slice(0, 100)) {
        const project = { id, name, folders };
        bytes += Buffer.byteLength(JSON.stringify(project));
        if (bytes > 40000) break;
        projects.push(project);
      }
      return { projects, truncated: this.data.workspaces.length > projects.length };
    }
    const byId = this.data.workspaces.find((w) => w.id === request.project);
    const matches = byId ? [byId] : this.data.workspaces.filter((w) => w.name.toLowerCase() === request.project.toLowerCase());
    if (matches.length !== 1) throw new HostError("Project not found or name is ambiguous. Use list_projects and an exact project ID.");
    const project = matches[0]!;
    const folder = request.folder ?? (project.folders.length === 1 ? project.folders[0] : undefined);
    if (!folder || !project.folders.includes(folder)) throw new HostError("Choose one registered project folder explicitly; no folder was added and no thread was created.");
    const checked = checkFolder(folder);
    if (!checked.ok || checked.real !== folder) throw new HostError("The registered folder is missing or has changed location. Re-add it through the project UI first.");
    const id = await this.createThread({ workspaceId: project.id, title: request.title, folders: [{ path: folder, access: "write" }] }, { titleByPi: true });
    // After creation, return the ID even on startup failure, so the user can recover without duplicating it.
    let messageSent = false;
    let opened = false;
    let warning: string | undefined;
    try {
      if (request.open || request.message) {
        const entry = this.ensureLive(id);
        await entry.started;
        if (entry.host.getState().agent.phase !== "ready") throw new HostError("The destination agent did not become ready. Open the created thread to retry startup.");
        if (request.message) {
          await entry.host.prompt(`[Agent-authored handoff from Pi Desk thread ${sourceId}. Only the following message was transferred; no transcript or permissions were copied.]\n\n${request.message}`);
          messageSent = true;
        }
        if (request.open) {
          for (const listener of this.navigation) listener(sourceId, id);
          opened = (this.live.get(id)?.viewers ?? 0) > 0; // it may have been put to sleep again by now
        }
      }
    } catch (err) {
      warning = err instanceof Error ? err.message : "The thread was created, but its handoff did not complete.";
    }
    return { threadId: id, projectId: project.id, folder, messageSent, opened, ...(warning ? { warning } : {}) };
  }

  renameThread(id: string, title: string): void {
    this.thread(id);
    const next = title.replace(/\s+/g, " ").trim().slice(0, MAX_TITLE_CHARS);
    if (next === "") throw new HostError("A thread needs a title.");
    this.update(id, (thread) => {
      thread.title = next;
      delete thread.titleAuto;
    });
  }

  /** Take a thread off the lists. Its session, its folders and its artifacts stay. Not while a page is showing it or Pi is working in it. */
  async archiveThread(id: string): Promise<void> {
    this.thread(id);
    if (this.heldElsewhere(id)) throw new HostError(OPEN_ELSEWHERE);
    const entry = this.live.get(id);
    if (entry && entry.viewers > 0) throw new HostError("That thread is open. Open another thread first.");
    if (entry && (entry.activity === "working" || entry.activity === "needs-you")) throw new HostError("Pi is working in that thread. Stop it first.");
    // Off the list first: while its Pi stops, nobody may open it again.
    this.update(id, (thread) => void (thread.archived = true));
    if (this.frontId === id) this.frontId = this.sorted()[0]?.id ?? null;
    await this.sleep(id);
    // A work folder that nothing was ever saved in is not worth keeping. One with anything in it stays.
    const archived = this.data.threads.find((t) => t.id === id);
    if (archived) this.dropEmptyWorkDir(archived);
  }

  /** Put an archived thread back on the list. */
  unarchiveThread(id: string): void {
    this.refresh();
    if (!this.data.threads.some((t) => t.id === id && t.archived)) throw new HostError("That thread is not among the archived any more.");
    this.update(id, (thread) => void delete thread.archived);
  }

  /**
   * Forget a thread and delete its conversation: the record here and Pi's
   * session file. Its folders, a worktree made for it, and anything saved in
   * its work folder in the knowledge base stay. Not while a page is showing it
   * or Pi is working in it. Threads branched from it stay, as threads of their own.
   */
  async deleteThread(id: string): Promise<void> {
    this.refresh();
    const thread = this.data.threads.find((t) => t.id === id);
    if (!thread) throw new HostError("That thread is not there any more.");
    // Its session file must not be deleted under a Pi that another window is running on it.
    if (this.heldElsewhere(id)) throw new HostError(OPEN_ELSEWHERE);
    const entry = this.live.get(id);
    if (entry && entry.viewers > 0) throw new HostError("That thread is open. Open another thread first.");
    if (entry && (entry.activity === "working" || entry.activity === "needs-you")) throw new HostError("Pi is working in that thread. Stop it first.");
    // Off the list first, as in `archiveThread`; its Pi must be gone before its session file is.
    this.update(id, (t) => void (t.archived = true));
    if (this.frontId === id) this.frontId = this.sorted()[0]?.id ?? null;
    await this.sleep(id);
    await this.stopping.get(id);
    this.dropEmptyWorkDir(thread);
    this.change((data) => void (data.threads = data.threads.filter((t) => t.id !== id)));
    this.noWorkDirSaid.delete(id);
    this.receiptsChecked.delete(id);
    // Only a file that is a session's by its name, and that no other thread names.
    const file = thread.sessionFile;
    if (file !== undefined && file.endsWith(".jsonl") && !this.data.threads.some((t) => t.sessionFile === file)) rmSync(file, { force: true });
    rmSync(join(this.options.foldersDir, `${id}.json`), { force: true });
    rmSync(contextFileFor(join(this.options.foldersDir, `${id}.json`)), { force: true });
    rmSync(join(this.options.stateDir, "outcomes", `${id}.json`), { force: true });
  }

  // ---- the intent -------------------------------------------------------------------------

  /** Your messages in the thread so far: the "turn" the intent's rules count in. */
  private turnOf(threadId: string): number {
    const host = this.live.get(threadId)?.host;
    if (host === undefined) {
      const intent = this.data.threads.find((t) => t.id === threadId)?.intent;
      return intent === undefined ? 0 : Math.max(intent.setTurn, intent.checkedTurn);
    }
    return host.getState().timeline.filter((item) => item.kind === "user").length;
  }

  /** Pi called `set_intent`: apply it under the ownership rules (`applyIntentCall`). */
  private onIntentCall(threadId: string, call: IntentCall): void {
    if (!this.data.threads.some((t) => t.id === threadId)) return;
    const turn = this.turnOf(threadId);
    this.update(threadId, (thread) => void (thread.intent = applyIntentCall(thread.intent, call, turn)));
  }

  /** Pi changed a file: note the folder, so a change somewhere new asks Pi to check the intent (`noteChangedFolder`). */
  private watchForDrift(threadId: string, event: { type: string; toolName?: unknown; args?: unknown }): void {
    if (event.type !== "tool_execution_start" || (event.toolName !== "write" && event.toolName !== "edit")) return;
    const path = typeof event.args === "object" && event.args !== null ? (event.args as { path?: unknown }).path : undefined;
    const thread = this.data.threads.find((t) => t.id === threadId);
    if (typeof path !== "string" || thread?.intent === undefined) return;
    const cwd = thread.cwd === "" ? this.options.conversationsDir : thread.cwd;
    const next = noteChangedFolder(thread.intent, areaOf(isAbsolute(path) ? path : join(cwd, path), cwd));
    if (next !== thread.intent) this.update(threadId, (t) => void (t.intent = next));
  }

  /**
   * Something you did in the intent panel. An answer goes to Pi as a message; a split branches the thread into
   * one about the detour and returns its id, so the page can show it.
   */
  async intentAction(threadId: string, action: IntentAction): Promise<string | undefined> {
    const thread = this.thread(threadId);
    const turn = this.turnOf(threadId);
    let next: ThreadIntent;
    try {
      next = applyIntentAction(thread.intent, action, turn);
    } catch (err) {
      throw new HostError(err instanceof Error ? err.message : String(err));
    }
    if (action.action === "answer") {
      const question = thread.intent?.question;
      if (question === undefined) throw new HostError("That question was already answered.");
      const host = this.ensureLive(threadId).host;
      await host.send(answerMessage(question.text, action.answer));
      this.update(threadId, (t) => void (t.intent = next));
      return undefined;
    }
    if (action.action === "split") {
      const detour = splitIntent(thread.intent);
      if (detour === null) throw new HostError("There is nothing to split off.");
      const child = await this.branchThread(threadId);
      this.update(child, (t) => {
        t.title = detour.text.slice(0, MAX_TITLE_CHARS);
        // Words Pi wrote are part of the conversation: they are the title, and never a folder's name in the knowledge base.
        if (detour.by === "pi") t.titleAuto = true;
        else delete t.titleAuto;
        t.intent = { text: detour.text, ...(detour.doneWhen !== undefined ? { doneWhen: detour.doneWhen } : {}), by: detour.by, setTurn: turn, checkedTurn: turn, areas: [] };
      });
      this.update(threadId, (t) => void (t.intent = next));
      return child;
    }
    this.update(threadId, (t) => void (t.intent = next));
    return undefined;
  }

  /**
   * Start a new thread from a thread as it stands: a copy of its conversation
   * in a session file of its own, with the same folders. What is said in one
   * from then on is not seen by the other. The files are not copied: both
   * threads work in the same folders. The branch gets its own work folder in
   * the knowledge base, in the same project.
   */
  async branchThread(id: string): Promise<string> {
    this.refresh();
    const parent = this.thread(id);
    const activity = this.live.get(id)?.activity;
    if (activity === "working" || activity === "needs-you") throw new HostError("Pi is working in that thread. Branch it when it is done, so that the branch has the whole answer.");
    let sessionFile: string | undefined;
    if (parent.used && parent.sessionFile !== undefined) {
      if (!existsSync(parent.sessionFile)) throw new HostError(`The session file of that thread was not found (${parent.sessionFile}), so there is no conversation to branch from.`);
      try {
        sessionFile = await (this.options.forkSession ?? forkStoredSession)(parent.sessionFile, parent.cwd === "" ? this.options.conversationsDir : parent.cwd);
      } catch (err) {
        throw new HostError(`The conversation could not be copied: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const suffix = " (branch)";
    return this.addThread({
      workspaceId: parent.workspaceId,
      title: `${parent.title.slice(0, MAX_TITLE_CHARS - suffix.length)}${suffix}`,
      // A title made up from the conversation stays one: it must not name the branch's folder in the knowledge base.
      ...(parent.titleAuto ? { titleAuto: true } : {}),
      ...(parent.kbProject !== undefined ? { kbProject: parent.kbProject } : {}),
      cwd: parent.cwd,
      ...(parent.worktree ? { worktree: { ...parent.worktree } } : {}),
      extras: structuredClone(parent.extras),
      ...(sessionFile !== undefined ? { sessionFile, used: true } : {}),
      parentId: id,
    });
  }

  // ---- the knowledge base --------------------------------------------------------------

  /** The projects and work folders a thread's memory can be chosen from. */
  memoryPlaces(): MemoryPlaces {
    return memoryPlaces(this.options.kbRoot);
  }

  /** A choice of memory as it may be stored: plain names, and a work folder only if it is there. */
  private checkedMemory(choice: MemoryChoice): MemoryChoice {
    if (!isKbProject(choice.project)) throw new HostError("A project in the knowledge base is named in lowercase letters, digits and hyphens.");
    if (choice.topic === undefined) return { project: choice.project };
    const dir = workDir(this.options.kbRoot, choice.project, choice.topic);
    if (!isKbTopic(choice.topic) || !isDir(dir) || !this.insideKb(dir)) throw new HostError("That work folder is not in the knowledge base.");
    return { project: choice.project, topic: choice.topic };
  }

  /**
   * Keep the thread's memory somewhere else from now on: another project, an
   * existing work folder, or (without `topic`) a new one named after the
   * thread. Nothing is moved: what the thread saved before stays where it is,
   * except a work folder that is still empty, which is removed.
   */
  setMemory(threadId: string, choice: MemoryChoice): void {
    this.refresh();
    const thread = this.thread(threadId);
    // The place it has already is never refused, also when its work folder is not made yet.
    const same = choice.project === this.kbProjectOf(thread) && choice.topic === thread.topic;
    const next = same ? choice : this.checkedMemory(choice);
    if (same) {
      // The same place. Say that it was chosen, so that a folder added later does not move it.
      if (thread.kbProject === undefined) this.update(threadId, (t) => void (t.kbProject = next.project));
      return;
    }
    this.dropEmptyWorkDir(thread);
    this.update(threadId, (t) => {
      t.kbProject = next.project;
      if (next.topic !== undefined) t.topic = next.topic;
      else delete t.topic;
    });
    this.noWorkDirSaid.delete(threadId);
    this.syncFolders(threadId); // the gate lets go of the old place, and knows the new one if it is there
  }

  /**
   * A prompt is about to be passed on: the thread has its work folder, so Pi
   * has somewhere to keep what it learns, and the gate knows the thread's
   * folders as they are now. A work folder that cannot be made does not hold
   * the prompt up; the thread is told once.
   */
  prepareForPrompt(threadId: string): void {
    if (!this.data.threads.some((t) => t.id === threadId && !t.archived)) return; // not a thread any more: the host says what is wrong
    try {
      this.ensureWorkDir(threadId);
      this.noWorkDirSaid.delete(threadId); // it worked: a later failure is news again
    } catch (err) {
      this.syncFolders(threadId);
      if (this.noWorkDirSaid.has(threadId)) return;
      this.noWorkDirSaid.add(threadId);
      this.live.get(threadId)?.host.notice("warning", `This thread has no folder in the knowledge base yet, so Pi has nowhere to keep notes: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** The thread's work folder, made if it is not there. Its topic is settled here at the latest. */
  private ensureWorkDir(threadId: string): string {
    let thread = this.thread(threadId);
    if (thread.topic === undefined) {
      // A title Pi Desk made up from the first message is part of the conversation, and the conversation
      // does not go into the knowledge base: such a thread gets a plain name there until you name it.
      const wanted = thread.titleAuto || thread.title === DEFAULT_THREAD_TITLE ? `thread-${thread.created.slice(0, 10)}-${thread.id.slice(0, 4)}` : slugify(thread.title);
      const topic = this.uniqueTopic(this.kbProjectOf(thread), wanted, threadId);
      this.update(threadId, (t) => void (t.topic = topic));
      thread = this.thread(threadId);
    }
    const dir = this.workDirOf(thread);
    if (dir === null) throw new HostError("The thread has no place in the knowledge base.");
    const made = !isDir(dir);
    // Looked at before anything is made: a project folder that is a link would have the new folder made wherever it leads.
    const project = projectDir(this.options.kbRoot, this.kbProjectOf(thread));
    if (isDir(project) && !this.insideKb(project)) throw new HostError(`${project} is a link to a place outside the knowledge base. Pi Desk does not save there.`);
    try {
      if (made) mkdirSync(dir, { recursive: true });
    } catch (err) {
      throw new HostError(`The thread's folder in the knowledge base could not be made (${dir}): ${(err as NodeJS.ErrnoException).code ?? "error"}.`);
    }
    if (!this.insideKb(dir)) throw new HostError(`${dir} is a link to a place outside the knowledge base. Pi Desk does not save there.`);
    this.syncFolders(threadId); // Pi may now write there
    if (made) this.emit();
    return real(dir);
  }

  private tagged(artifacts: ArtifactInfo[]): ArtifactInfo[] {
    return artifacts.map((artifact) => {
      // The thread whose memory it is in; failing that, a workspace whose project it is in.
      const thread = this.data.threads.find((t) => !t.archived && t.topic === artifact.topic && this.kbProjectOf(t) === artifact.project);
      const workspaceId = thread?.workspaceId ?? (artifact.project === NO_FOLDER_PROJECT ? NO_FOLDER_WORKSPACE : this.data.workspaces.find((w) => w.kbProject === artifact.project)?.id);
      return { ...artifact, ...(workspaceId !== undefined ? { workspaceId } : {}), ...(thread ? { threadId: thread.id } : {}) };
    });
  }

  /** Every artifact in the knowledge base, or one thread's. */
  artifacts(threadId?: string): ArtifactInfo[] {
    if (threadId === undefined) return this.tagged(listArtifacts(this.options.kbRoot));
    const thread = this.thread(threadId);
    if (thread.topic === undefined) return [];
    return this.tagged(listArtifacts(this.options.kbRoot, { project: this.kbProjectOf(thread), topic: thread.topic }));
  }

  artifactText(path: string): { path: string; text: string } {
    return readArtifactText(this.options.kbRoot, path);
  }

  private kbUrl(path: string): string {
    const rel = path.slice(real(this.options.kbRoot).length + 1);
    return `/kb/${rel.split("/").map(encodeURIComponent).join("/")}`;
  }

  /** The explainer in a work folder: `rel` names its `script.json` (relative to the knowledge base); without it, the thread's own. */
  explainer(threadId: string | undefined, rel?: string): ExplainerAnswer {
    const none: ExplainerAnswer = { script: null, base: "", audio: {}, canNarrate: false, narrating: false };
    let dir: string | null = null;
    if (rel !== undefined) {
      const match = /^(projects\/[^/]+\/work\/[^/]+)\/explainer\/script\.json$/.exec(rel);
      if (!match?.[1] || rel.split("/").some((part) => part.startsWith(".") || part === "")) throw new HostError("That is not an explainer in the knowledge base.");
      dir = join(real(this.options.kbRoot), match[1]);
    } else if (threadId !== undefined) dir = this.workDirOf(this.thread(threadId));
    if (dir === null || !isDir(dir)) return none;
    // A work folder that is a link to somewhere else is not in the knowledge base.
    if (!real(dir).startsWith(real(this.options.kbRoot) + sep)) return none;
    const found = readExplainer(real(dir));
    const python = findKokoroPython(this.options.stateDir);
    const base = this.kbUrl(found.dir);
    return {
      script: found.script,
      ...(found.problem !== undefined ? { problem: found.problem } : {}),
      base,
      audio: Object.fromEntries(Object.entries(found.audio).map(([id, line]) => [id, { url: `${base}/${line.file}`, seconds: line.seconds }])),
      ...(found.video !== undefined ? { video: `${base}/${encodeURIComponent(found.video)}` } : {}),
      canNarrate: python.ok,
      ...(python.ok ? {} : { narrateProblem: python.problem }),
      narrating: this.narrating.has(found.dir),
    };
  }

  /** Speak the thread's explainer. Resolves when the sound is built; rejects with a message fit to show. */
  async narrate(threadId: string): Promise<{ spoken: number; kept: number }> {
    const dir = this.workDirOf(this.thread(threadId));
    const found = dir !== null && isDir(dir) && real(dir).startsWith(real(this.options.kbRoot) + sep) ? readExplainer(real(dir)) : null;
    if (!found?.script) throw new HostError(found?.problem ?? "This thread has no explainer yet. Make one first.");
    const python = findKokoroPython(this.options.stateDir);
    if (!python.ok) throw new HostError(python.problem);
    if (this.narrating.has(found.dir)) throw new HostError("Narration is already being built for this thread.");
    this.narrating.add(found.dir);
    try {
      return await (this.options.narrate ?? buildNarration)(found.dir, found.script, python.python);
    } catch (err) {
      throw new HostError(err instanceof Error ? err.message : String(err));
    } finally {
      this.narrating.delete(found.dir);
    }
  }

  /** Ask Pi, in the thread, to make an artifact and save it in the thread's work folder. */
  async makeArtifact(threadId: string, kind: ArtifactRequest): Promise<void> {
    const host = this.live.get(threadId)?.host;
    if (!host || host.getState().agent.phase !== "ready") throw new HostError("The agent is not running.");
    if (host.getState().run.phase !== "idle") throw new HostError("Pi is working. Ask again when it is done.");
    const dir = this.ensureWorkDir(threadId);
    await host.prompt(artifactPrompt(kind, dir));
  }

  /** The memory files of a thread: what Pi reads by itself where the thread runs, and the project's notes. */
  private memoryOf(thread: StoredThread): MemoryFile[] {
    const cwd = thread.cwd === "" ? this.options.conversationsDir : thread.cwd;
    const notes = this.kbFolders(thread).find((folder) => folder.role === "notes")?.path ?? null;
    return memoryFiles(cwd, notes);
  }

  /** The text of one of a thread's memory files. Only a file the overview lists is read: the page names it, it does not choose it. */
  memoryText(threadId: string, path: string): { path: string; text: string } {
    const file = this.memoryOf(this.thread(threadId)).find((entry) => entry.path === path);
    if (!file) throw new HostError("That is not one of this thread's memory files.");
    const stat = lstatSync(file.path);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new HostError("That memory file is a link, or not a file. Pi Desk does not follow it.");
    if (stat.size > MAX_MEMORY_TEXT_BYTES) throw new HostError(`That file is larger than ${Math.round(MAX_MEMORY_TEXT_BYTES / 1024)} KB.`);
    return { path: file.path, text: readFileSync(file.path, "utf8") };
  }

  async overview(threadId: string): Promise<OverviewAnswer> {
    const thread = this.thread(threadId);
    const state = this.live.get(threadId)?.host.getState();
    const memory = this.memoryOf(thread);
    const context = state?.usage?.context;
    const used = context?.tokens ?? null;
    const folders = await Promise.all(
      this.foldersOf(thread).map(async (folder): Promise<OverviewFolder> => {
        const inKb = folder.role === "notes" || folder.role === "work";
        const branch = inKb ? undefined : await currentBranch(folder.path);
        const changed = inKb || folder.access === "read" ? undefined : await changedFiles(folder.path);
        const name = folder.role === "notes" ? "Project notes" : folder.role === "work" ? "Artifacts of this thread" : folder.worktree ? folderName(folder.worktree.repo) : folderName(folder.path);
        return { ...folder, name, ...(branch !== undefined ? { branch } : {}), ...(changed !== undefined ? { changed: changed.length, changedFiles: changed.slice(0, MAX_CHANGED_LISTED) } : {}) };
      }),
    );
    const work = this.workDirOf(thread);
    return {
      threadId,
      messages: state ? messageCount(state) : 0,
      context: { used, window: context?.window ?? state?.session?.model?.contextWindow ?? null, percent: context?.percent ?? null },
      parts: state ? contextParts(state, memory, used) : [],
      memory,
      folders,
      artifacts: this.artifacts(threadId),
      workDir: work ?? workDir(this.options.kbRoot, this.kbProjectOf(thread), "…"),
      workDirExists: work !== null && isDir(work),
    };
  }

  /**
   * Save where the thread stands as a file in its work folder. What is saved:
   * the folders, their branches and changed files, the context figures, the
   * artifacts, and your note. Not the conversation.
   */
  async saveSnapshot(threadId: string, note: string): Promise<string> {
    const dir = this.ensureWorkDir(threadId);
    const thread = this.thread(threadId);
    const overview = await this.overview(threadId);
    const state = this.live.get(threadId)?.host.getState();
    const now = this.now();
    const lines: string[] = [`# Snapshot: ${thread.titleAuto ? (thread.topic ?? "thread") : plain(thread.title.replace(/\s+/g, " "))}`, "", `- Saved: ${now.toISOString()}`, `- Project: ${plain(this.workspace(thread.workspaceId)?.name ?? "No folder")}`];
    if (state?.session?.model) lines.push(`- Model: ${plain(state.session.model.name)}`);
    if (overview.context.used !== null && overview.context.window !== null) lines.push(`- Context: ${overview.context.used} of ${overview.context.window} tokens${overview.context.percent !== null ? ` (${Math.round(overview.context.percent)}%)` : ""}`);
    if (state) lines.push(`- Messages: ${overview.messages}`); // not known for a thread whose Pi is not running
    if (note.trim() !== "") lines.push("", "## Note", "", note.trim());
    lines.push("", "## Folders", "");
    for (const folder of overview.folders) {
      const facts = [folder.role === "primary" ? "Pi's working folder" : folder.role, folder.access === "write" ? "read and write" : "read only", folder.branch ? `branch ${plain(folder.branch)}` : "", folder.worktree ? `worktree of ${plain(folder.worktree.repo)}` : ""].filter(Boolean);
      lines.push(`- ${code(folder.path)}: ${facts.join(", ")}`);
      if (folder.role === "notes" || folder.role === "work" || folder.access === "read") continue;
      const changed = (await changedFiles(folder.path)) ?? [];
      for (const file of changed.slice(0, 50)) lines.push(`  - changed: ${code(file)}`);
      if (changed.length > 50) lines.push(`  - … and ${changed.length - 50} more`);
    }
    if (overview.artifacts.length > 0) {
      lines.push("", "## Artifacts", "");
      for (const artifact of overview.artifacts) lines.push(`- ${plain(artifact.title)} (${artifact.kind}): ${code(artifact.rel)}`);
    }
    const file = saveSnapshot(dir, `${lines.join("\n")}\n`, now);
    this.emit();
    return file;
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }
}

/** The thread a window showed most recently, if any was ever shown. */
function lastViewed(threads: readonly StoredThread[]): StoredThread | undefined {
  let best: StoredThread | undefined;
  for (const thread of threads) if (thread.viewedAt !== undefined && (best?.viewedAt === undefined || Date.parse(thread.viewedAt) > Date.parse(best.viewedAt))) best = thread;
  return best;
}
