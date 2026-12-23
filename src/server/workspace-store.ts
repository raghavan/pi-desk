/**
 * Workspaces and threads, as they are remembered between runs.
 *
 * One JSON file in Pi Desk's settings folder. Pi's session files stay where
 * Pi keeps them; a thread only names its session file. Every change reads the
 * file, applies the change and writes it back (write beside it, then rename),
 * so a Pi Desk window sees what another one saved before. There is no lock:
 * two windows saving within the same few milliseconds can lose one change.
 *
 * Reading is forgiving in one direction only: a record that does not have the
 * expected shape is dropped, never guessed at. A file whose text is not ours
 * is treated as empty for reading, and is NOT overwritten: it is moved aside
 * first, so a damaged file can still be looked at. A file that is there but
 * cannot be read (no permission, a disk error) is an error, for reading and
 * for changing, and is left as it is.
 *
 * Two more cases where saving would lose something. A file written by a newer
 * Pi Desk (a higher `version`) may hold records this build cannot read: it is
 * read as far as it can be, and never written. And when records of a file of
 * this version are dropped on reading, a copy of the file as it was is kept
 * beside it before the first save.
 */
import { copyFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { MAX_THREAD_FOLDERS, MAX_TITLE_CHARS, NO_FOLDER_WORKSPACE, isKbProject, isKbTopic } from "../shared/hub.ts";
import type { FolderAccess } from "../shared/hub.ts";
import { parseIntent } from "../shared/intent.ts";
import type { ThreadIntent } from "../shared/intent.ts";
import { isRecord } from "../shared/is-record.ts";

export interface StoredWorkspace {
  id: string;
  name: string;
  folders: string[];
  kbProject: string;
}

export interface StoredFolder {
  path: string;
  access: FolderAccess;
  /** `path` is a worktree made for the thread. */
  worktree?: { repo: string; branch: string };
}

export interface StoredThread {
  id: string;
  workspaceId: string;
  title: string;
  /** The title was made up (from the first message, or a session's name): the first real message may still replace "New thread". */
  titleAuto?: boolean;
  /**
   * The knowledge base project the thread's memory is in, when it is not the workspace's: one you chose, or the
   * one named after the folder the thread works in. Absent, the workspace's project is used.
   */
  kbProject?: string;
  /** The work folder's name in the knowledge base, once decided. It does not change when the thread is renamed. */
  topic?: string;
  created: string;
  lastActive: string;
  /** Pi's working folder: a real path, or "" for a thread that has none (it runs in Pi Desk's own empty folder). */
  cwd: string;
  /** Set when `cwd` is a worktree made for the thread. */
  worktree?: { repo: string; branch: string };
  /** The other folders the thread may use. */
  extras: StoredFolder[];
  sessionFile?: string;
  sessionId?: string;
  /** Something was said in it. An unused thread's session file need not exist; a used one's must. */
  used?: boolean;
  /** Hidden from the lists. The session, its files and its artifacts are left as they are. */
  archived?: boolean;
  /** The thread it was branched from: it began as a copy of that thread's conversation. */
  parentId?: string;
  /** When Pi last finished a turn in it. */
  turnEndedAt?: string;
  /** Its place in the review queue: when it last joined the queue. Older stores may have it later than `turnEndedAt`, from the "Later" button that is gone. */
  queuedAt?: string;
  /** When you last saw or reviewed it. It waits for review while `queuedAt` is later than this. */
  reviewedAt?: string;
  /** When a window last showed it. The app reopens on the thread shown last, so a restart or an update puts you back where you were. */
  viewedAt?: string;
  /** What the conversation is for (see `shared/intent.ts`). */
  intent?: ThreadIntent;
}

export interface StoreData {
  workspaces: StoredWorkspace[];
  threads: StoredThread[];
}

const VERSION = 1;
/** Threads kept; beyond this the archived, then the least recently active, are forgotten. */
export const MAX_THREADS = 2000;

export class WorkspaceStore {
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  read(): StoreData {
    return parse(this.readRaw()).data;
  }

  /** Apply `change` to the stored data and save the result. Returns what was saved. */
  mutate(change: (data: StoreData) => void): StoreData {
    const raw = this.readRaw();
    const { data, dropped, version } = parse(raw);
    // What a newer version wrote is not rewritten by an older one: what this one cannot read would be gone.
    if (version > VERSION) throw new Error(`The list of threads (${this.file}) was written by a newer Pi Desk, and this one would lose part of it by saving. Update Pi Desk. Nothing was changed.`);
    // Records that could not be read are not in what is saved below: the file as it was is kept beside it.
    if (dropped > 0) copyFileSync(this.file, `${this.file}.before-dropping-${dropped}-${Date.now()}`);
    // A file that is there but is not ours to read is kept, not replaced.
    if (raw !== null && !looksLikeOurs(raw)) {
      try {
        renameSync(this.file, `${this.file}.unreadable-${Date.now()}`);
      } catch {
        // If it cannot be moved it is overwritten below; there is nothing else to do with it.
      }
    }
    change(data);
    trim(data);
    mkdirSync(dirname(this.file), { recursive: true });
    const next = `${this.file}.next-${process.pid}`;
    writeFileSync(next, `${JSON.stringify({ version: VERSION, ...data }, null, 1)}\n`, { mode: 0o600 });
    renameSync(next, this.file);
    return data;
  }

  /**
   * The file's text, or null when there is no file. Any other failure (no permission, a disk error) is thrown:
   * taken for "no file", the next change would write a near-empty list over a good one.
   */
  private readRaw(): string | null {
    try {
      return readFileSync(this.file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }
}

function looksLikeOurs(raw: string): boolean {
  try {
    const value: unknown = JSON.parse(raw);
    return isRecord(value) && Array.isArray(value["workspaces"]) && Array.isArray(value["threads"]);
  } catch {
    return false;
  }
}

/** `dropped`: how many records of the file are not in `data` (damaged, of a newer shape, twice there, of a project that is gone). */
function parse(raw: string | null): { data: StoreData; dropped: number; version: number } {
  const empty = { data: { workspaces: [], threads: [] }, dropped: 0, version: VERSION };
  if (raw === null) return empty;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return empty;
  }
  if (!isRecord(value) || !Array.isArray(value["workspaces"]) || !Array.isArray(value["threads"])) return empty;
  const ids = new Set<string>();
  const workspaces = value["workspaces"].flatMap((entry) => {
    const workspace = parseWorkspace(entry);
    if (!workspace || ids.has(workspace.id)) return []; // two windows can each have added the same one
    ids.add(workspace.id);
    return [workspace];
  });
  const known = new Set([NO_FOLDER_WORKSPACE, ...workspaces.map((w) => w.id)]);
  const seen = new Set<string>();
  const threads = value["threads"].flatMap((entry) => {
    const thread = parseThread(entry);
    if (!thread || !known.has(thread.workspaceId) || seen.has(thread.id)) return [];
    seen.add(thread.id);
    return [thread];
  });
  const version = typeof value["version"] === "number" && Number.isInteger(value["version"]) ? value["version"] : VERSION;
  return { data: { workspaces, threads }, dropped: value["workspaces"].length - workspaces.length + value["threads"].length - threads.length, version };
}

const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const isId = (value: unknown): value is string => typeof value === "string" && ID.test(value);
const isPath = (value: unknown): value is string => typeof value === "string" && value.startsWith("/") && value.length <= 4096 && !value.includes("\0");
const isText = (value: unknown, max: number): value is string => typeof value === "string" && value.trim() !== "" && value.length <= max;
const isTime = (value: unknown): value is string => typeof value === "string" && !Number.isNaN(Date.parse(value));

function parseWorkspace(value: unknown): StoredWorkspace | null {
  if (!isRecord(value) || !isId(value["id"]) || value["id"] === NO_FOLDER_WORKSPACE || !isText(value["name"], MAX_TITLE_CHARS) || !Array.isArray(value["folders"])) return null;
  const kbProject = isKbProject(value["kbProject"]) ? value["kbProject"] : null;
  if (kbProject === null) return null;
  return { id: value["id"], name: value["name"], folders: [...new Set(value["folders"].filter(isPath))], kbProject };
}

function parseWorktree(value: unknown): { repo: string; branch: string } | undefined {
  return isRecord(value) && isPath(value["repo"]) && isText(value["branch"], 200) ? { repo: value["repo"], branch: value["branch"] } : undefined;
}

function parseThread(value: unknown): StoredThread | null {
  if (!isRecord(value) || !isId(value["id"]) || !isId(value["workspaceId"]) || !isText(value["title"], MAX_TITLE_CHARS)) return null;
  if (!isTime(value["created"]) || !isTime(value["lastActive"])) return null;
  const cwd = value["cwd"] === "" ? "" : isPath(value["cwd"]) ? value["cwd"] : null;
  if (cwd === null) return null;
  const extras: StoredFolder[] = [];
  for (const entry of Array.isArray(value["extras"]) ? value["extras"].slice(0, MAX_THREAD_FOLDERS) : []) {
    if (!isRecord(entry) || !isPath(entry["path"]) || extras.some((e) => e.path === entry["path"])) continue;
    const worktree = parseWorktree(entry["worktree"]);
    // Anything but an explicit "write" is read-only: a damaged record must not widen what Pi may change.
    extras.push({ path: entry["path"], access: entry["access"] === "write" ? "write" : "read", ...(worktree ? { worktree } : {}) });
  }
  const worktree = parseWorktree(value["worktree"]);
  const topic = isKbTopic(value["topic"]) ? value["topic"] : undefined;
  const kbProject = isKbProject(value["kbProject"]) ? value["kbProject"] : undefined;
  return {
    id: value["id"],
    workspaceId: value["workspaceId"],
    title: value["title"],
    ...(value["titleAuto"] === true ? { titleAuto: true } : {}),
    ...(kbProject !== undefined ? { kbProject } : {}),
    ...(topic !== undefined ? { topic } : {}),
    created: value["created"],
    lastActive: value["lastActive"],
    cwd,
    ...(worktree && cwd !== "" ? { worktree } : {}),
    extras,
    ...(isPath(value["sessionFile"]) ? { sessionFile: value["sessionFile"] } : {}),
    ...(isText(value["sessionId"], 200) ? { sessionId: value["sessionId"] } : {}),
    ...(value["used"] === true ? { used: true } : {}),
    ...(value["archived"] === true ? { archived: true } : {}),
    ...(isId(value["parentId"]) && value["parentId"] !== value["id"] ? { parentId: value["parentId"] } : {}),
    ...(isTime(value["turnEndedAt"]) ? { turnEndedAt: value["turnEndedAt"] } : {}),
    ...(isTime(value["queuedAt"]) ? { queuedAt: value["queuedAt"] } : {}),
    ...(isTime(value["reviewedAt"]) ? { reviewedAt: value["reviewedAt"] } : {}),
    ...(isTime(value["viewedAt"]) ? { viewedAt: value["viewedAt"] } : {}),
    ...withIntent(parseIntent(value["intent"])),
  };
}

const withIntent = (intent: ThreadIntent | null) => (intent === null ? {} : { intent });

function trim(data: StoreData): void {
  if (data.threads.length <= MAX_THREADS) return;
  const byAge = data.threads.slice().sort((a, b) => Number(a.archived === true) - Number(b.archived === true) || Date.parse(b.lastActive) - Date.parse(a.lastActive));
  const keep = new Set(byAge.slice(0, MAX_THREADS).map((thread) => thread.id));
  data.threads = data.threads.filter((thread) => keep.has(thread.id));
}
