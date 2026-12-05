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

/** The last part of a path: what a folder is called on a chip. */
export function folderName(path: string): string {
  const parts = path.split("/").filter((part) => part !== "");
  return parts.at(-1) ?? path;
}
