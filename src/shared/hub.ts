/**
 * Workspaces and threads: what the sidebar and the overview show.
 *
 *   workspace  a named project with a set of folders (repositories)
 *   thread     one conversation: a Pi session, the folders it may use, and the
 *              place in the knowledge base where its artifacts are kept
 *
 * This is not part of `AppState`. `AppState` is one conversation, replicated
 * action by action. The hub is the list of all of them; it is small, changes
 * rarely, and is sent whole each time it changes.
 *
 * Java analogy: `AppState` is one aggregate; this is the read model that lists
 * the aggregates.
 */
import type { ThreadIntent } from "./intent.ts";
import { parsePromptNotes } from "./folders.ts";
import { parseViewing } from "./viewing.ts";

export type FolderAccess = "write" | "read";

/** What a folder is to a thread. */
export type FolderRole =
  /** Pi's working folder. Always read and write. */
  | "primary"
  /** Another folder the thread may use. */
  | "extra"
  /** The project's notes in the knowledge base (read), and the thread's own work folder there (write). */
  | "notes"
  | "work";

export interface ThreadFolder {
  path: string;
  role: FolderRole;
  access: FolderAccess;
  /** Set when `path` is a git worktree made for this thread: the repository it belongs to, and its branch. */
  worktree?: { repo: string; branch: string };
}

export interface WorkspaceInfo {
  id: string;
  name: string;
  /** Real, absolute paths. */
  folders: string[];
  /** Those of `folders` that are no longer folders on disk (deleted, moved). A new thread leaves them out. */
  gone?: string[];
  /** The folder name under `projects/` in the knowledge base. */
  kbProject: string;
}

export type ThreadActivity =
  /** No Pi process is running for it. Opening it starts one. */
  | "asleep"
  | "starting"
  | "idle"
  | "working"
  /** Pi is waiting for an answer to a permission question. */
  | "needs-you"
  | "crashed";

export interface ThreadInfo {
  id: string;
  workspaceId: string;
  title: string;
  /** ISO times. */
  created: string;
  lastActive: string;
  /** The primary folder first, when there is one. */
  folders: ThreadFolder[];
  /** Where its memory is kept in the knowledge base. */
  memory: ThreadMemory;
  activity: ThreadActivity;
  /** The thread this one was branched from, while that thread is still known. */
  parentId?: string;
  /** Present while it waits for your review: Pi finished a turn you have not seen. See `reviewQueue`. */
  review?: ThreadReview;
  /** What the conversation is for, once Pi or you said (`shared/intent.ts`). Shown at the top of the artifacts panel. */
  intent?: ThreadIntent;
}

/** A thread waiting for review. ISO times. */
export interface ThreadReview {
  /** When Pi finished the turn. */
  finishedAt: string;
  /** Its place in the queue: the oldest goes first. Later than `finishedAt` after "Later". */
  queuedAt: string;
}

/** The threads waiting for review, the one that has waited longest first. */
export function reviewQueue(threads: readonly ThreadInfo[]): ThreadInfo[] {
  return threads.filter((thread) => thread.review !== undefined).sort((a, b) => Date.parse(a.review!.queuedAt) - Date.parse(b.review!.queuedAt));
}

/**
 * A thread's memory: the folder in the knowledge base where its artifacts,
 * snapshots and notes are kept, `projects/<project>/work/<topic>/`. Pi may
 * write there, and may read the rest of that project.
 */
export interface ThreadMemory {
  project: string;
  /** Absent until the work folder is named: at the first message, or when something is first saved. */
  topic?: string;
}

/** A choice of memory for a thread. Without `topic` the thread gets a new work folder, named after it. */
export interface MemoryChoice {
  project: string;
  /** An existing work folder of that project. */
  topic?: string;
}

/** The projects in the knowledge base and the work folders of each: what a thread's memory can be chosen from. */
export interface MemoryPlaces {
  projects: Array<{ name: string; topics: string[] }>;
}

/** A folder name under `projects/`: what `slugify` makes, and never `traces` (see `knowledge.ts`). */
export function isKbProject(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value) && value !== "traces";
}

/** A folder name under a project's `work/`. */
export function isKbTopic(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,79}$/.test(value) && value !== "traces";
}

/** The knowledge base project of conversations that belong to no project. Its threads may not read one another's folders. */
export const NO_FOLDER_PROJECT = "conversations";

/**
 * The project a thread's memory goes to when none was chosen: the one named
 * after the folder Pi works in, if the knowledge base has it; else the
 * workspace's.
 */
export function defaultMemoryProject(workspaceProject: string, workingFolder: string | undefined, exists: (project: string) => boolean): string {
  if (workingFolder === undefined) return workspaceProject;
  const named = slugify(workingFolder.split("/").filter(Boolean).at(-1) ?? "", "");
  return named !== workspaceProject && named !== NO_FOLDER_PROJECT && isKbProject(named) && exists(named) ? named : workspaceProject;
}

export interface HubState {
  workspaces: WorkspaceInfo[];
  /** Most recently active first. */
  threads: ThreadInfo[];
  /** Threads taken off the list, most recently active first. They can be put back, or deleted. */
  archived: ThreadInfo[];
  /** Where artifacts are kept. */
  kbRoot: string;
  /** "Add folder" opens the Mac's folder dialog (the app). Otherwise the page asks for a path. */
  folderDialog: boolean;
}

/** The workspace for conversations that have no folder. It always exists and cannot be renamed. */
export const NO_FOLDER_WORKSPACE = "none";

export const DEFAULT_THREAD_TITLE = "New thread";
export const MAX_TITLE_CHARS = 120;
export const MAX_WORKSPACES = 100;
/** As many as a conversation can have added folders (`MAX_FOLDERS` in `folder-list.ts`). */
export const MAX_THREAD_FOLDERS = 16;

// ---- artifacts --------------------------------------------------------------

export type ArtifactKind = "explainer" | "diagram" | "problems" | "snapshot" | "note";

export const ARTIFACT_KIND_LABEL: Record<ArtifactKind, string> = {
  explainer: "Explainer videos",
  diagram: "Diagrams",
  problems: "Problems and solutions",
  snapshot: "Snapshots",
  note: "Notes and specs",
};

/**
 * What an artifact holds, whatever it was saved as: the headings the lists of
 * artifacts are grouped under, in `ARTIFACT_CONTENT_ORDER`.
 */
export type ArtifactContent = "video" | "audio" | "image" | "page" | "document" | "code" | "data";

export const ARTIFACT_CONTENT_ORDER: readonly ArtifactContent[] = ["video", "audio", "image", "page", "document", "code", "data"];

export const ARTIFACT_CONTENT_LABEL: Record<ArtifactContent, string> = {
  video: "Video",
  audio: "Audio",
  image: "Images and diagrams",
  page: "Web pages",
  document: "Documents",
  code: "Code",
  data: "Data",
};

const CONTENT_EXTENSIONS: Record<ArtifactContent, readonly string[]> = {
  video: [".mp4"],
  audio: [".wav", ".m4a", ".mp3"],
  image: [".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".mmd"],
  page: [".html"],
  document: [".md", ".txt"],
  code: [".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".css", ".py", ".sh", ".go", ".rs", ".java", ".kt", ".swift", ".rb", ".c", ".h", ".cpp", ".sql"],
  data: [".json", ".yaml", ".yml", ".toml", ".csv", ".tsv", ".xml"],
};

const CONTENT_OF_EXTENSION: ReadonlyMap<string, ArtifactContent> = new Map(ARTIFACT_CONTENT_ORDER.flatMap((content) => CONTENT_EXTENSIONS[content].map((ext) => [ext, content] as const)));

/** The content type of a file, from its extension (".py", any case); undefined for a file that is no artifact. */
export const artifactContentOf = (extension: string): ArtifactContent | undefined => CONTENT_OF_EXTENSION.get(extension.toLowerCase());

/** Artifacts under their content types, in the fixed order; within one, the most recently changed first. Types with nothing are left out. */
export function artifactsByContent<T extends Pick<ArtifactInfo, "content" | "modified">>(artifacts: readonly T[]): Array<{ content: ArtifactContent; artifacts: T[] }> {
  return ARTIFACT_CONTENT_ORDER.map((content) => ({ content, artifacts: artifacts.filter((artifact) => artifact.content === content).sort((a, b) => b.modified.localeCompare(a.modified)) })).filter((group) => group.artifacts.length > 0);
}

export interface ArtifactInfo {
  /** Absolute path of the file (for an explainer: its `script.json`). */
  path: string;
  /** The same, relative to the knowledge base. Used in `/kb/<rel>` addresses. */
  rel: string;
  kind: ArtifactKind;
  /** What it holds: a video, sound, a picture, code… An explainer is a video. */
  content: ArtifactContent;
  title: string;
  /** ISO time of the last change. */
  modified: string;
  /** The knowledge base project and work folder it is in. */
  project: string;
  topic: string;
  /** The workspace and thread that own that work folder, when one does. */
  workspaceId?: string;
  threadId?: string;
  /**
   * What a video is shown by in a list, relative to the knowledge base like `rel`: the video file itself (a frame
   * of it is shown), or for an explainer with no finished video, its first scene's picture.
   */
  thumb?: string;
  /** One short fact: "5 scenes", "2 solved · 1 open". */
  detail?: string;
  /** How it can be shown: as text (markdown), as an image, by the explainer player, as a web page (an `.html` file, drawn in a locked frame), or by the browser's own video or sound player. */
  view: "markdown" | "image" | "explainer" | "text" | "html" | "video" | "audio";
}

/** What can be asked of Pi with one button. */
export type ArtifactRequest = "explainer" | "data-flow" | "architecture" | "problems";
export const ARTIFACT_REQUESTS: readonly ArtifactRequest[] = ["explainer", "data-flow", "architecture", "problems"];
export const ARTIFACT_REQUEST_LABEL: Record<ArtifactRequest, string> = {
  explainer: "Explainer",
  "data-flow": "Data flow diagram",
  architecture: "Architecture diagram",
  problems: "Problems and solutions",
};

// ---- the explainer ----------------------------------------------------------

export interface ExplainerBeat {
  /** Shown as the caption. */
  text: string;
  /** Spoken instead of `text`, where a spelling has to be changed for the voice. */
  say?: string;
}

export interface ExplainerScene {
  id: string;
  title: string;
  beats: ExplainerBeat[];
  /** A picture for the scene: the name of an SVG or PNG file beside `script.json`. */
  image?: string;
}

export interface ExplainerScript {
  title: string;
  scenes: ExplainerScene[];
}

export interface ExplainerAnswer {
  /** Null when the thread has no explainer yet, or its script cannot be read (`problem` says why). */
  script: ExplainerScript | null;
  problem?: string;
  /** `/kb/…` address of the folder the script is in, for the scenes' pictures. */
  base: string;
  /** Spoken lines that exist, by `<scene id>.<beat number>`: the address of the sound and its length in seconds. */
  audio: Record<string, { url: string; seconds: number }>;
  /** A finished video file beside the script, if someone made one. It is played instead of the scenes. */
  video?: string;
  /** Can narration be built on this machine, and is a build running? */
  canNarrate: boolean;
  narrating: boolean;
  /** Why narration cannot be built, in words. */
  narrateProblem?: string;
}

/** Validate an explainer script. Returns the script, or the reason it is not one. */
export function parseExplainerScript(value: unknown): { ok: true; script: ExplainerScript } | { ok: false; problem: string } {
  if (!isRecord(value) || !Array.isArray(value["scenes"])) return { ok: false, problem: 'script.json needs a "scenes" list.' };
  const scenes: ExplainerScene[] = [];
  const seen = new Set<string>();
  for (const [index, raw] of value["scenes"].slice(0, 40).entries()) {
    if (!isRecord(raw) || !Array.isArray(raw["beats"])) return { ok: false, problem: `Scene ${index + 1} needs a "beats" list.` };
    const id = typeof raw["id"] === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/.test(raw["id"]) && !seen.has(raw["id"]) ? raw["id"] : freeSceneId(index + 1, seen);
    seen.add(id);
    const beats: ExplainerBeat[] = [];
    for (const beat of raw["beats"].slice(0, 30)) {
      if (!isRecord(beat) || typeof beat["text"] !== "string" || beat["text"].trim() === "") continue;
      const say = typeof beat["say"] === "string" && beat["say"].trim() !== "" ? beat["say"].slice(0, 1000) : undefined;
      beats.push({ text: beat["text"].slice(0, 1000), ...(say !== undefined ? { say } : {}) });
    }
    if (beats.length === 0) continue;
    const image = typeof raw["image"] === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}\.(svg|png)$/.test(raw["image"]) ? raw["image"] : undefined;
    scenes.push({ id, title: typeof raw["title"] === "string" && raw["title"].trim() !== "" ? raw["title"].slice(0, 120) : `Scene ${index + 1}`, beats, ...(image !== undefined ? { image } : {}) });
  }
  if (scenes.length === 0) return { ok: false, problem: "script.json has no scene with a line to say." };
  return { ok: true, script: { title: typeof value["title"] === "string" && value["title"].trim() !== "" ? value["title"].slice(0, 120) : "Explainer", scenes } };
}

/** "scene-3", or "scene-3-2" when a scene already took that name: two scenes with one id would share their sound files. */
function freeSceneId(number: number, taken: ReadonlySet<string>): string {
  let id = `scene-${number}`;
  for (let n = 2; taken.has(id); n++) id = `scene-${number}-${n}`;
  return id;
}

/** How long a line is shown when there is no sound for it: reading speed, with a floor. */
export function readingSeconds(text: string): number {
  return Math.max(2.5, Math.min(14, text.split(/\s+/).filter(Boolean).length / 2.6));
}

// ---- the overview -----------------------------------------------------------

export interface OverviewFolder extends ThreadFolder {
  name: string;
  /** The branch checked out there, when it is a git repository. */
  branch?: string;
  /** How many files differ from the last commit. */
  changed?: number;
  /** Which they are, relative to the folder: the first `MAX_CHANGED_LISTED` of them. */
  changedFiles?: string[];
}

/** A folder with more changed files than this lists the first ones; `changed` is still the whole count. */
export const MAX_CHANGED_LISTED = 200;

export interface MemoryFile {
  path: string;
  /** What to call it: "AGENTS.md", "CONTEXT.md". */
  name: string;
  /** Where it is from, in a word or two: the folder's name, "Pi settings", "knowledge base". */
  from: string;
  /** `loaded`: Pi reads it itself when it starts. `available`: in a folder Pi may read; it is not given up front. */
  how: "loaded" | "available";
  /** Estimated from the file's length. */
  tokens: number;
}

export interface ContextPart {
  label: string;
  tokens: number;
}

export interface OverviewAnswer {
  threadId: string;
  messages: number;
  /** What Pi reports. Null when it has not said (no model call yet, or just after a compaction). */
  context: { used: number | null; window: number | null; percent: number | null };
  /** Where the context went. Estimates from text length (about four characters to a token), except "System and tools", which is the remainder. */
  parts: ContextPart[];
  memory: MemoryFile[];
  folders: OverviewFolder[];
  artifacts: ArtifactInfo[];
  /** Where this thread's artifacts are kept, and whether that folder exists yet. */
  workDir: string;
  workDirExists: boolean;
}

/** About four characters to a token: good enough to show proportions, and said to be an estimate wherever it is shown. */
export function estimateTokens(chars: number): number {
  return Math.round(chars / 4);
}

// ---- what a new thread's folder can be ----------------------------------------

export interface FolderFacts {
  path: string;
  name: string;
  /** Is it the top folder of a git repository (so a worktree can be made of it)? */
  repo: boolean;
  branch?: string;
  /** Why a worktree cannot be made, when it is not a repository's top folder. */
  worktreeProblem?: string;
}

/** A folder as chosen in the "new thread" dialog. */
export interface NewThreadFolder {
  path: string;
  access: FolderAccess;
  /** Make a worktree on this branch instead of using the folder as it is. Write access only. */
  branch?: string;
}

// ---- small pure helpers -------------------------------------------------------

/** "Offline save & sync!" → "offline-save-sync". At most six words, never empty. */
export function slugify(text: string, fallback = "thread"): string {
  const words = text
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "") // "é" is "e" plus an accent after NFKD: drop the accent, keep the letter
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter(Boolean)
    .slice(0, 6);
  const slug = words.join("-").slice(0, 60).replace(/-+$/, "");
  return slug === "" ? fallback : slug;
}

/** A thread's title from the first thing asked in it: the first line, without what the app put in front of it. */
export function titleFromMessage(text: string): string {
  const message = parseViewing(parsePromptNotes(text).message).message;
  const line = message.trim().split("\n")[0]?.trim() ?? "";
  return line.length > 70 ? `${line.slice(0, 69).trimEnd()}…` : line;
}

/** A git branch name we are willing to create: plain characters, no "..", no leading "-" or "/". */
export function isBranchName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(name) && !name.includes("..") && !name.includes("//") && !name.endsWith("/") && !name.endsWith(".lock") && !name.endsWith(".");
}

export function threadsOf(hub: HubState, workspaceId: string): ThreadInfo[] {
  return hub.threads.filter((thread) => thread.workspaceId === workspaceId);
}

export function primaryFolder(thread: ThreadInfo): ThreadFolder | undefined {
  return thread.folders.find((folder) => folder.role === "primary");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
