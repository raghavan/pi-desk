/**
 * The folders the user added to the conversation, as the permission gate
 * learns of them.
 *
 * The gate runs inside Pi; the list is decided in the Pi Desk server. Pi gives
 * an extension no way to receive a message from outside, so the server writes
 * the list to a small file and tells the gate where it is (an environment
 * variable set when Pi is started). The gate reads the file before every tool
 * call, which is why a folder added in the middle of a run counts at once.
 *
 * Reading is strict and fails closed. Anything unexpected (no file, bad JSON,
 * another session's list, a folder that is gone or is not a folder, one that
 * would take in the whole home folder) means "that folder was not added".
 *
 * Java analogy: a properties file that an admin tool rewrites and the service
 * re-reads on each request, instead of a management API the service lacks.
 */
import { mkdirSync, readFileSync, realpathSync as realpathAsWritten, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, sep } from "node:path";

export const FOLDERS_FILE_ENV = "PI_DESK_FOLDERS_FILE";
export const MAX_FOLDERS = 16;

/** In the spelling the disk has (see `policy.ts`). */
const realpathSync = (path: string): string => realpathAsWritten.native(path);

const within = (path: string, root: string): boolean => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/** The real location of `path` if it is a folder that may be added; otherwise why not. */
export function checkFolder(path: string, home: string = homedir()): { ok: true; real: string } | { ok: false; problem: string } {
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0")) return { ok: false, problem: "That is not a full path to a folder." };
  let real: string;
  try {
    real = realpathSync(path);
    if (!statSync(real).isDirectory()) return { ok: false, problem: `${path} is a file, not a folder.` };
  } catch {
    return { ok: false, problem: `${path} does not exist, or cannot be read.` };
  }
  let homeReal = home;
  try {
    homeReal = realpathSync(home);
  } catch {
    // An unreadable home folder cannot be inside anything we can name; compare by spelling.
  }
  if (within(homeReal, real)) {
    const what = real === homeReal ? "your home folder" : "a folder that contains your home folder";
    return { ok: false, problem: `${path} is ${what}. Pi can read everything in an added folder without asking, so add the one folder the work is in instead.` };
  }
  return { ok: true, real };
}

function sameFolder(entry: string, real: string, home: string): boolean {
  const checked = checkFolder(entry, home);
  return checked.ok && checked.real === real;
}

/** What the gate works with for one tool call. */
export interface FolderList {
  /** Real paths of the folders added to this session. */
  folders: string[];
  /** Those of `folders` that may be read but not changed. Absent means none. */
  readOnly?: string[];
  /**
   * Where the list itself is kept, then the places inside the added folders that stay closed (a knowledge
   * base folder's `traces`). No file tool may touch them, whatever was added.
   */
  sealed: string[];
}

/** Read the list for `sessionId`. Never throws. */
export function readFolderList(file: string | undefined, sessionId: string, home: string = homedir()): FolderList {
  if (file === undefined || file === "") return { folders: [], readOnly: [], sealed: [] };
  const sealed = [dirname(file)];
  try {
    const data: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof data !== "object" || data === null) return { folders: [], readOnly: [], sealed };
    const record = data as Record<string, unknown>;
    // The list belongs to one session. During a switch the file may still describe the previous one.
    if (record["sessionId"] !== sessionId || !Array.isArray(record["folders"])) return { folders: [], readOnly: [], sealed };
    // Closed places that cannot be read are a damaged file: which parts of the folders are closed is then unknown, so none is given.
    const places: unknown = record["sealed"] ?? [];
    if (!Array.isArray(places) || places.some((place) => typeof place !== "string" || place === "")) return { folders: [], readOnly: [], sealed };
    sealed.push(...(places as string[]));
    const folders: string[] = [];
    for (const entry of record["folders"].slice(0, MAX_FOLDERS)) {
      const checked = typeof entry === "string" ? checkFolder(entry, home) : null;
      if (checked?.ok && !folders.includes(checked.real)) folders.push(checked.real);
    }
    // A list of read-only folders that cannot be read is a damaged file: every added folder is then read-only.
    const closed = record["readOnly"] === undefined ? [] : Array.isArray(record["readOnly"]) ? record["readOnly"] : null;
    if (closed === null) return { folders, readOnly: [...folders], sealed };
    const readOnly = folders.filter((folder) => closed.some((entry) => typeof entry === "string" && sameFolder(entry, folder, home)));
    // An entry that names none of the folders is damage too: the server never writes one. Better all closed than one open by mistake.
    const strays = closed.some((entry) => typeof entry !== "string" || !folders.some((folder) => sameFolder(entry, folder, home)));
    return { folders, readOnly: strays ? [...folders] : readOnly, sealed };
  } catch {
    return { folders: [], readOnly: [], sealed };
  }
}

/** Replace the list in one step (write beside it, then rename), so the gate never reads half a file. */
export function writeFolderList(file: string, sessionId: string, folders: readonly string[], readOnly: readonly string[] = [], sealed: readonly string[] = []): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const next = `${file}.next`;
  writeFileSync(next, `${JSON.stringify({ sessionId, folders, ...(readOnly.length === 0 ? {} : { readOnly }), ...(sealed.length === 0 ? {} : { sealed }) })}\n`, { mode: 0o600 });
  renameSync(next, file);
}
