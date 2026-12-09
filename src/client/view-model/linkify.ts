/**
 * Finds file references in Pi's replies and turns them into links.
 *
 * A piece of text becomes a link only when it names a file that exists in the
 * project. That is what keeps "Node.js", "e.g." and version numbers from being
 * underlined: they look like file names and are not on the list.
 */
import type { ReaderTarget } from "../state/reader-reducer.ts";

export interface FileIndex {
  /** Every project file, relative to the project folder. */
  paths: ReadonlySet<string>;
  /** File name → the paths that end in it. */
  byName: ReadonlyMap<string, readonly string[]>;
  cwd: string;
}

export function buildFileIndex(files: readonly string[], cwd: string): FileIndex {
  const byName = new Map<string, string[]>();
  for (const path of files) {
    const name = path.slice(path.lastIndexOf("/") + 1);
    const list = byName.get(name);
    if (list) list.push(path);
    else byName.set(name, [path]);
  }
  return { paths: new Set(files), byName, cwd };
}

/** What may stand right before a file name: white space, an opening bracket or quote, or the punctuation that ends a clause. */
const OPENS = /[\s([{<"'`“‘«*+=,;|>!?—–-]/;

export type Segment = string | { text: string; target: ReaderTarget };

// Something that could be a path: path characters ending in ".ext", optionally followed by ":line" and ":column".
// A leading "~" is allowed for paths in the home folder.
const CANDIDATE = /~?[A-Za-z0-9_@.\-/]*[A-Za-z0-9_\-]\.[A-Za-z0-9]{1,8}(?::\d+){0,2}/g;

/**
 * An absolute ("/Users/…/a.ts") or home ("~/notes/a.md") path to a file: a link
 * even when it is outside the project, since the reader may open it (or will
 * say why not). At least two folders deep, so "/a.b" stays text.
 */
export function isFullPath(written: string): boolean {
  return /^(?:~|\/[A-Za-z0-9_@.\-]+)(?:\/[A-Za-z0-9_@.\-]+)+\.[A-Za-z0-9]{1,8}$/.test(written) && !written.startsWith("//");
}

/** The path a written reference opens: a project file, or an absolute or home path as written. */
export function resolveRef(written: string, index: FileIndex | null): string | null {
  const found = index ? resolveFile(written, index) : null;
  if (found !== null) return found;
  return isFullPath(written) ? written : null;
}

/** "a/b.ts:12:3" → the path, line and column. */
export function parseRef(text: string): { written: string; line?: number; column?: number } {
  const [, written = "", line, column] = /^(.*?)(?::(\d+))?(?::(\d+))?$/.exec(text) ?? [];
  return { written, ...(line ? { line: Number(line) } : {}), ...(column ? { column: Number(column) } : {}) };
}

/** The project file that `written` names, if exactly one does. */
export function resolveFile(written: string, index: FileIndex): string | null {
  let path = written.replace(/^\.\//, "");
  if (index.cwd !== "" && path.startsWith(`${index.cwd}/`)) path = path.slice(index.cwd.length + 1);
  if (index.paths.has(path)) return path;
  // A shortened path ("lib/db.ts" for "apps/web/src/lib/db.ts"), or a bare file name.
  const candidates = index.byName.get(path.slice(path.lastIndexOf("/") + 1)) ?? [];
  const matching = path.includes("/") ? candidates.filter((full) => full.endsWith(`/${path}`)) : candidates;
  return matching.length === 1 ? (matching[0] ?? null) : null; // ambiguous names are left as text
}

export function linkifyText(text: string, index: FileIndex | null): Segment[] {
  const usable = index !== null && index.paths.size > 0 ? index : null;
  // Without a list of the project's files only full paths can be recognised; that needs a "/".
  if (usable === null && !text.includes("/")) return [text];
  const segments: Segment[] = [];
  let last = 0;
  for (const match of text.matchAll(CANDIDATE)) {
    const whole = match[0];
    // Part of a web address (after "https:" and its slashes) or of a longer word: not a file name. A word may be
    // in any script ("日本/src/a.ts" is not "/src/a.ts"), so only a space or opening punctuation may come before.
    const before = match.index > 0 ? text[match.index - 1] : "";
    if (before !== undefined && before !== "" && !OPENS.test(before)) continue;
    const { written, line, column } = parseRef(whole);
    const path = resolveRef(written, usable);
    if (path === null) continue;
    if (match.index > last) segments.push(text.slice(last, match.index));
    segments.push({ text: whole, target: { path, ...(line !== undefined ? { line } : {}), ...(column !== undefined ? { column } : {}) } });
    last = match.index + whole.length;
  }
  if (last < text.length) segments.push(text.slice(last));
  return segments;
}
