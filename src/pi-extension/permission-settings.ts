/**
 * What the user has settled about permissions, kept between runs: for each
 * thread, when Pi asks before a command (the mode) and whether commands run
 * without the user's logins ("read-only internet"); and what a thread that
 * chose nothing starts with, for one project or for every project.
 *
 * One JSON file in Pi Desk's own settings folder, outside every project. The
 * server writes the threads' choices (the chips under the message box). The
 * defaults are written by hand, by the user:
 *
 *   "every":    { "mode": "all", "readOnly": true }               every project
 *   "projects": { "/real/path/of/project": { "mode": "ask" } }    one project
 *
 * A thread's own choice beats its project's, which beats "every", which beats
 * `NO_SETTINGS`. The permission
 * gate, inside Pi, reads it before every tool call, which is how a change
 * takes effect in the middle of a run. This is the same arrangement as the
 * list of added folders (`folder-list.ts`), and for the same reason: Pi gives
 * an extension no way to be told something from outside.
 *
 * The folder is sealed: no file tool may touch it, and commands that run
 * without the user's logins cannot write to it (`sandbox.ts`). Otherwise the
 * agent could give itself permissions.
 *
 * Reading fails closed. A missing or damaged file means "ask every time,
 * without your logins".
 */
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isPermissionMode } from "../shared/permission-wire.ts";
import type { PermissionMode } from "../shared/permission-wire.ts";

export const PERMISSIONS_FILE_ENV = "PI_DESK_PERMISSIONS_FILE";

/**
 * Where the file is kept, given Pi Desk's settings folder.
 *
 * In a folder of its own, because the folder that holds it is sealed whole.
 * Pi Desk's settings folder also holds the conversations that have no project
 * folder; with the file directly in it, Pi could not read or write in the
 * folder such a conversation runs in.
 */
export function permissionsFileIn(stateDir: string): string {
  return join(stateDir, "permissions", "permissions.json");
}

/** Tells the gate which thread it serves (the server sets it when it starts Pi). Absent: the project's own settings apply. */
export const THREAD_ENV = "PI_DESK_THREAD";

/** Threads remembered. The oldest are forgotten first; a forgotten thread starts again from its project's settings. */
export const MAX_THREADS = 500;
const MAX_THREAD_CHARS = 200;

/** The settings as they apply to one thread. */
export interface PermissionSettings {
  mode: PermissionMode;
  /** "Read-only internet": commands run without the user's logins. */
  readOnly: boolean;
  /** May the reading tools leave the thread's folders (see `policy.ts`, rule 3a)? One switch for every project. Off unless chosen. */
  readAnywhere: boolean;
}

export const NO_SETTINGS: PermissionSettings = { mode: "ask", readOnly: true, readAnywhere: false };

interface Choice {
  mode?: PermissionMode;
  readOnly?: boolean;
}
interface Stored {
  readAnywhere: boolean;
  /** What a thread starts with when neither it nor its project chose. Written by hand. */
  every: Choice;
  projects: Record<string, Choice>;
  threads: Record<string, Choice>;
}

/** A project is known by where its folder really is. */
export function projectKey(projectDir: string): string {
  try {
    return realpathSync(projectDir);
  } catch {
    return projectDir;
  }
}

const isThread = (thread: string | undefined): thread is string => typeof thread === "string" && thread !== "" && thread.length <= MAX_THREAD_CHARS;

function settingsOf(stored: Stored, projectDir: string, thread: string | undefined): PermissionSettings {
  const key = projectKey(projectDir);
  const project: Choice = Object.hasOwn(stored.projects, key) ? (stored.projects[key] as Choice) : {};
  const own: Choice = isThread(thread) && Object.hasOwn(stored.threads, thread) ? (stored.threads[thread] as Choice) : {};
  return {
    mode: own.mode ?? project.mode ?? stored.every.mode ?? NO_SETTINGS.mode,
    readOnly: own.readOnly ?? project.readOnly ?? stored.every.readOnly ?? NO_SETTINGS.readOnly,
    readAnywhere: stored.readAnywhere,
  };
}

/** Read the settings for `thread` of the project in `projectDir` (no thread: the project's own). Never throws. */
export function readPermissionSettings(file: string | undefined, projectDir: string, thread?: string): PermissionSettings {
  if (file === undefined || file === "") return NO_SETTINGS;
  return settingsOf(load(file), projectDir, thread);
}

export type SettingsChange =
  | { type: "mode"; mode: PermissionMode }
  | { type: "read_only"; on: boolean }
  | { type: "read_anywhere"; on: boolean };

/** Apply one change for `thread` (no thread: for the project) and return the settings as they now are. */
export function changePermissionSettings(file: string, projectDir: string, change: SettingsChange, thread?: string): PermissionSettings {
  const stored = load(file);
  const key = projectKey(projectDir);
  const project: Choice = Object.hasOwn(stored.projects, key) ? (stored.projects[key] as Choice) : {};
  /** The thread's own choice, moved to the end so that it is the last to be forgotten. */
  const mine = (): Choice => {
    if (!isThread(thread)) return project;
    const own: Choice = Object.hasOwn(stored.threads, thread) ? (stored.threads[thread] as Choice) : {};
    delete stored.threads[thread];
    stored.threads[thread] = own;
    return own;
  };
  switch (change.type) {
    case "mode":
      mine().mode = change.mode;
      break;
    case "read_only":
      mine().readOnly = change.on;
      break;
    case "read_anywhere":
      stored.readAnywhere = change.on;
      break;
  }
  // Only a change without a thread is the project's own; otherwise the projects stay as the user wrote them.
  if (!isThread(thread)) stored.projects[key] = project;
  const threads = Object.keys(stored.threads);
  for (const old of threads.slice(0, Math.max(0, threads.length - MAX_THREADS))) delete stored.threads[old];
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const next = `${file}.next`;
  writeFileSync(next, `${JSON.stringify({ version: 2, ...stored }, null, 1)}\n`, { mode: 0o600 });
  renameSync(next, file);
  return settingsOf(stored, projectDir, thread);
}

function choices(raw: unknown): Record<string, Choice> {
  const out: Record<string, Choice> = {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return out;
  for (const [name, value] of Object.entries(raw)) {
    if (typeof value !== "object" || value === null) continue;
    const entry = value as Record<string, unknown>;
    // A mode this version does not know (an older file's) is no choice: the thread asks every time.
    out[name] = { ...(isPermissionMode(entry["mode"]) ? { mode: entry["mode"] } : {}), ...(typeof entry["readOnly"] === "boolean" ? { readOnly: entry["readOnly"] } : {}) };
  }
  return out;
}

function load(file: string): Stored {
  const empty: Stored = { readAnywhere: false, every: {}, projects: {}, threads: {} };
  try {
    const data: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof data !== "object" || data === null || Array.isArray(data)) return empty;
    const record = data as Record<string, unknown>;
    // Only an explicit `true` opens reading up: a damaged file must not.
    return {
      readAnywhere: record["readAnywhere"] === true,
      // Checked like a project's entry: a mode this version does not know, or a readOnly that is not true or false, is no choice.
      every: choices({ every: record["every"] })["every"] ?? {},
      projects: choices(record["projects"]),
      threads: choices(record["threads"]),
    };
  } catch {
    return empty;
  }
}
