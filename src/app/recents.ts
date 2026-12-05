/**
 * The "Open Recent" list: project folders, most recent first.
 * The list logic is pure; reading and writing the file is kept to two small functions.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const MAX_RECENTS = 10;

/** Put `dir` at the front, without duplicates, keeping at most `MAX_RECENTS`. */
export function addRecent(list: readonly string[], dir: string): string[] {
  return [dir, ...list.filter((entry) => entry !== dir)].slice(0, MAX_RECENTS);
}

/** Read the list. A missing or damaged file is an empty list; folders that no longer exist are dropped. */
export function loadRecents(file: string, isFolder: (path: string) => boolean = folderExists): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const seen = new Set<string>();
  const list: string[] = [];
  for (const entry of parsed as unknown[]) {
    if (typeof entry !== "string" || seen.has(entry) || !isFolder(entry)) continue;
    seen.add(entry);
    list.push(entry);
  }
  return list.slice(0, MAX_RECENTS);
}

/** Write the list. Written to a temporary file first, so a crash cannot leave half a file. */
export function saveRecents(file: string, list: readonly string[]): void {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(list.slice(0, MAX_RECENTS), null, 2)}\n`);
  renameSync(temporary, file);
}

function folderExists(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}
