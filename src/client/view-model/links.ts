/**
 * Which parts of a tool card name a file that the reader can open.
 * Pure functions: the components only draw what these return.
 *
 * The paths produced here are suggestions. The server decides whether a path
 * may be opened (inside the project, a text file, not too large).
 */
import type { ReaderTarget } from "../state/reader-reducer.ts";
import { isRecord } from "../../shared/is-record.ts";

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/**
 * Join a tool's base folder and a path it printed. An absolute path stands on its own, and so does one in
 * the home folder ("~", "~/notes/a.md"): Pi's tools and the reader both read "~" as home, not as a folder's name.
 */
export function joinPath(base: string, relative: string): string {
  if (relative.startsWith("/") || relative === "~" || relative.startsWith("~/")) return relative;
  const parts = `${base}/${relative}`.split("/");
  const out: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return `${base.startsWith("/") ? "/" : ""}${out.join("/")}`;
}

/** The file a card is about, for tools that work on one file. */
export function cardFile(toolName: string, args: unknown, cwd: string): ReaderTarget | null {
  const a = isRecord(args) ? args : {};
  if (toolName !== "read" && toolName !== "edit" && toolName !== "write") return null;
  const path = str(a["path"]);
  if (path === "") return null;
  const offset = a["offset"];
  return { path: joinPath(cwd, path), ...(typeof offset === "number" && offset > 0 ? { line: offset } : {}) };
}

export interface LineLink {
  target: ReaderTarget;
  /** The clickable part is `line.slice(start, end)`. */
  start: number;
  end: number;
}

/**
 * The file named by one line of a tool's output, if any.
 *  - `ls` prints entry names, folders with a trailing "/".
 *  - `find` prints paths relative to the folder it searched.
 *  - `grep` prints "path:line: text" (and "path-line- text" for context lines).
 */
export function outputLineLink(toolName: string, args: unknown, line: string, cwd: string): LineLink | null {
  const a = isRecord(args) ? args : {};
  const base = str(a["path"]) === "" ? cwd : joinPath(cwd, str(a["path"]));
  if (line.trim() === "" || line.startsWith("[")) return null; // blank lines and Pi's own notices ("[42 more…]")

  if (toolName === "ls" || toolName === "find") {
    const name = line.trim();
    if (name.endsWith("/")) return null; // a folder: there is nothing to read
    const start = line.indexOf(name);
    return { target: { path: joinPath(base, name) }, start, end: start + name.length };
  }
  if (toolName === "grep") {
    // A matching line ("path:12:") is tried first. Only when the line is not one is it read as a context
    // line ("path-12-"): a name like "2026-01-15-notes.md" would otherwise be cut at its first "-digits-".
    const match = /^(.+?):(\d+):/.exec(line) ?? /^(.+?)-(\d+)-/.exec(line);
    if (!match || match[1] === undefined || match[2] === undefined) return null;
    const file = match[1];
    // When grep was pointed at a single file, it prints that file's name, not a path below it.
    const path = base.endsWith(`/${file}`) && /\.[A-Za-z0-9]+$/.test(base) ? base : joinPath(base, file);
    return { target: { path, line: Number(match[2]) }, start: 0, end: file.length + 1 + match[2].length };
  }
  return null;
}

/**
 * A link to a place in the code, carried in the page address: `#open=src/a.ts:12:5`.
 * Line and column are optional. Returns `null` for any other hash.
 */
export function parseOpenHash(hash: string): ReaderTarget | null {
  const match = /^#open=(.+)$/.exec(hash);
  if (!match || match[1] === undefined) return null;
  let text: string;
  try {
    text = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  const where = /^(.*?)(?::(\d+))?(?::(\d+))?$/.exec(text);
  const path = where?.[1] ?? "";
  if (path === "") return null;
  const line = where?.[2] === undefined ? undefined : Number(where[2]);
  const column = where?.[3] === undefined ? undefined : Number(where[3]);
  return { path, ...(line !== undefined && line > 0 ? { line } : {}), ...(column !== undefined && column > 0 ? { column } : {}) };
}
