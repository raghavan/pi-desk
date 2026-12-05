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

export type Segment = string | { text: string; target: ReaderTarget };

// Something that could be a path: path characters ending in ".ext", optionally followed by ":line" and ":column".
const CANDIDATE = /[A-Za-z0-9_@.\-/]*[A-Za-z0-9_\-]\.[A-Za-z0-9]{1,8}(?::\d+){0,2}/g;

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
  if (index === null || index.paths.size === 0) return [text];
  const segments: Segment[] = [];
  let last = 0;
  for (const match of text.matchAll(CANDIDATE)) {
    const whole = match[0];
    const [, written = "", line, column] = /^(.*?)(?::(\d+))?(?::(\d+))?$/.exec(whole) ?? [];
    const path = resolveFile(written, index);
    if (path === null) continue;
    if (match.index > last) segments.push(text.slice(last, match.index));
    segments.push({ text: whole, target: { path, ...(line ? { line: Number(line) } : {}), ...(column ? { column: Number(column) } : {}) } });
    last = match.index + whole.length;
  }
  if (last < text.length) segments.push(text.slice(last));
  return segments;
}
