/**
 * Folders added to a conversation, as text.
 *
 * Pi's working folder is fixed when a session starts. A folder added later is
 * a second place Pi may work in, and Pi has to be told: the server puts one
 * line in front of the next prompt. The page reads that line back out of the
 * message, so it is drawn as a small label and not as part of what you typed.
 *
 * The same idea as the "what you are viewing" header in `viewing.ts`.
 */

const OPEN = "[Folders added to this conversation: ";
const CLOSE = ". Files in them need their full path.]";
const NONE = "[No folders are added to this conversation any more.]";

/** Put the note in front of a prompt. The paths are written as JSON strings, so any character in a path survives. */
export function formatFolderNote(folders: readonly string[], message: string): string {
  const note = folders.length === 0 ? NONE : `${OPEN}${folders.map((folder) => JSON.stringify(folder)).join(", ")}${CLOSE}`;
  return message === "" ? note : `${note}\n\n${message}`;
}

/** Split a message into the folders its note names (null when it has no note) and the rest. */
export function parseFolderNote(text: string): { folders: string[] | null; message: string } {
  const rest = (after: number) => text.slice(after).replace(/^\n{1,2}/, "");
  if (text.startsWith(NONE)) return { folders: [], message: rest(NONE.length) };
  if (!text.startsWith(OPEN)) return { folders: null, message: text };
  const end = text.indexOf(CLOSE);
  if (end === -1) return { folders: null, message: text };
  try {
    const folders: unknown = JSON.parse(`[${text.slice(OPEN.length, end)}]`);
    if (!Array.isArray(folders) || !folders.every((folder) => typeof folder === "string")) return { folders: null, message: text };
    return { folders, message: rest(end + CLOSE.length) };
  } catch {
    return { folders: null, message: text };
  }
}

// ---- the thread's memory ----------------------------------------------------------

/** A thread's places in the knowledge base, as Pi is told them. */
export interface MemoryPaths {
  /** The thread's own work folder: Pi may write there. */
  work?: string;
  /** The project's folder: Pi may read it. */
  notes?: string;
}

const MEMORY_OPEN = "[Memory of this thread, in the knowledge base.";
const MEMORY_WORK = [" Keep notes, specs and other artifacts of this work in ", ", by full path."] as const;
const MEMORY_NOTES = [" The project's notes are in ", ": read them, do not change them."] as const;
const MEMORY_NONE = "[This thread has no folder in the knowledge base at the moment. Do not write to the one named before.]";
const MEMORY_CLOSE = " The rest of the knowledge base is not open to this thread.]";
const QUOTED = '("(?:[^"\\\\]|\\\\.)*")';
const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const MEMORY_BODY = new RegExp(`^(?:${literal(MEMORY_WORK[0])}${QUOTED}${literal(MEMORY_WORK[1])})?(?:${literal(MEMORY_NOTES[0])}${QUOTED}${literal(MEMORY_NOTES[1])})?$`);

/**
 * Say where the thread's memory is, in front of a prompt. Pi is given these
 * folders like any added folder; this says what they are for, so it does not
 * go looking elsewhere in the knowledge base.
 */
export function formatMemoryNote(memory: MemoryPaths, message: string, gone = false): string {
  if (memory.work === undefined && memory.notes === undefined) {
    // It had a memory and has none now (the folder was removed): said once, or Pi keeps using a path that is refused.
    if (!gone) return message;
    return message === "" ? MEMORY_NONE : `${MEMORY_NONE}\n\n${message}`;
  }
  const work = memory.work === undefined ? "" : `${MEMORY_WORK[0]}${JSON.stringify(memory.work)}${MEMORY_WORK[1]}`;
  const notes = memory.notes === undefined ? "" : `${MEMORY_NOTES[0]}${JSON.stringify(memory.notes)}${MEMORY_NOTES[1]}`;
  const note = `${MEMORY_OPEN}${work}${notes}${MEMORY_CLOSE}`;
  return message === "" ? note : `${note}\n\n${message}`;
}

/** Split a message into the memory its note names (null when it has no note) and the rest. */
export function parseMemoryNote(text: string): { memory: MemoryPaths | null; message: string } {
  if (text.startsWith(MEMORY_NONE)) return { memory: {}, message: text.slice(MEMORY_NONE.length).replace(/^\n{1,2}/, "") };
  if (!text.startsWith(MEMORY_OPEN)) return { memory: null, message: text };
  const end = text.indexOf(MEMORY_CLOSE);
  if (end === -1) return { memory: null, message: text };
  const match = MEMORY_BODY.exec(text.slice(MEMORY_OPEN.length, end));
  if (!match) return { memory: null, message: text };
  try {
    const work: unknown = match[1] === undefined ? undefined : JSON.parse(match[1]);
    const notes: unknown = match[2] === undefined ? undefined : JSON.parse(match[2]);
    if ((work !== undefined && typeof work !== "string") || (notes !== undefined && typeof notes !== "string")) return { memory: null, message: text };
    return { memory: { ...(work !== undefined ? { work } : {}), ...(notes !== undefined ? { notes } : {}) }, message: text.slice(end + MEMORY_CLOSE.length).replace(/^\n{1,2}/, "") };
  } catch {
    return { memory: null, message: text };
  }
}

/** A prompt without what the server put in front of it: the folders note, then the memory note. */
export function parsePromptNotes(text: string): { folders: string[] | null; memory: MemoryPaths | null; message: string } {
  const folders = parseFolderNote(text);
  const memory = parseMemoryNote(folders.message);
  return { folders: folders.folders, memory: memory.memory, message: memory.message };
}

/** The last part of a path: what a folder is called on a chip. */
export function folderName(path: string): string {
  const parts = path.split("/").filter((part) => part !== "");
  return parts.at(-1) ?? path;
}
