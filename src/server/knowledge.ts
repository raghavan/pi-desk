/**
 * The knowledge base: where a thread's artifacts are kept, and how they are
 * found again.
 *
 *   <root>/projects/<project>/work/<topic>/
 *       explainer/script.json   the explainer (scenes and lines), with its pictures
 *       explainer/audio/        the spoken lines, built on this machine
 *       diagrams/*.svg|png|md   data flow, architecture, …
 *       problems.md             problems and solutions, as a checklist
 *       snapshots/*.md          where the thread stood at a moment (saved by earlier versions; still shown)
 *       README.md, spec.md, specs/, mocks/   whatever else the work folder holds
 *
 * The root is an ordinary folder on this Mac. Nothing here sends it anywhere,
 * and nothing here writes a conversation into it.
 *
 * Everything that reads on behalf of the page goes through `kbFile`, which
 * answers only for regular files really inside the root, and never for a
 * `traces/` folder or a hidden file.
 */
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import { artifactContentOf, isKbProject, isKbTopic, parseExplainerScript } from "../shared/hub.ts";
import type { ArtifactInfo, ArtifactKind, ExplainerScript, MemoryPlaces } from "../shared/hub.ts";

export const MAX_ARTIFACT_TEXT_BYTES = 512 * 1024;
const MAX_ARTIFACTS_PER_WORK_DIR = 300;
/** How many files of one work folder are looked at. Far above the artifact limit: most files in a busy folder are no artifacts, and must not use it up. */
const MAX_FILES_LOOKED_AT = 5000;
const MAX_WORK_DIRS = 2000;
const MAX_DEPTH = 3;

const IMAGE = new Set([".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp"]);
/** Files that are read as text: code, data, plain text, a page's source, a diagram written as text. */
const isText = (ext: string): boolean => {
  const content = artifactContentOf(ext);
  return content === "code" || content === "data" || ext === ".txt" || ext === ".mmd" || ext === KB_PAGE;
};

/** The one kind of file the `/kb/` route sends as a page that may run its own scripts (see `serveKbFile`). */
export const KB_PAGE = ".html";

/** What the `/kb/` route may send, and as what. Anything else is refused. */
export const KB_MIME: Readonly<Record<string, string>> = {
  [KB_PAGE]: "text/html; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".mp3": "audio/mpeg",
};

/** Where artifacts are kept: `PI_DESK_KB_DIR`, else `~/llm-knowledge` when there is one, else a folder of Pi Desk's own. */
export function resolveKbRoot(stateDir: string, home: string = homedir()): string {
  const chosen = process.env["PI_DESK_KB_DIR"];
  // `resolve` drops a trailing slash (and "./", "//"): callers compare paths by prefix, and "…/kb/" matches nothing.
  if (chosen) return resolve(chosen);
  const shared = join(home, "llm-knowledge");
  try {
    if (statSync(shared).isDirectory()) return shared;
  } catch {
    // not there
  }
  return join(stateDir, "knowledge");
}

export function projectDir(kbRoot: string, project: string): string {
  return join(kbRoot, "projects", project);
}

export function workDir(kbRoot: string, project: string, topic: string): string {
  return join(kbRoot, "projects", project, "work", topic);
}

const within = (path: string, root: string): boolean => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

function real(path: string): string | null {
  try {
    return realpathSync.native(path); // the spelling the disk has
  } catch {
    return null;
  }
}

const hiddenOrTrace = (rel: string): boolean => rel.split(/[\\/]/).some((part) => part.startsWith(".") || part.toLowerCase() === "traces");

/**
 * The real path of a file in the knowledge base that the page may be given,
 * or null. `path` may be absolute or relative to the root.
 */
export function kbFile(kbRoot: string, path: string): string | null {
  if (path.includes("\0")) return null;
  const root = real(kbRoot);
  if (root === null) return null;
  const target = real(path.startsWith("/") ? path : join(root, path));
  if (target === null || !within(target, root) || target === root) return null;
  if (hiddenOrTrace(relative(root, target))) return null;
  try {
    return statSync(target).isFile() ? target : null;
  } catch {
    return null;
  }
}

/** The text of an artifact. Throws with a message fit to show. */
export function readArtifactText(kbRoot: string, path: string): { path: string; text: string } {
  const file = kbFile(kbRoot, path);
  if (file === null) throw new Error("That file is not in the knowledge base.");
  const ext = extname(file).toLowerCase();
  if (ext !== ".md" && !isText(ext)) throw new Error("That file is not text.");
  const size = statSync(file).size;
  if (size > MAX_ARTIFACT_TEXT_BYTES) throw new Error(`That file is larger than ${Math.round(MAX_ARTIFACT_TEXT_BYTES / 1024)} KB.`);
  return { path: file, text: readFileSync(file, "utf8") };
}

// ---- listing ------------------------------------------------------------------

/** Every artifact in the knowledge base, or only those of one work folder. Newest first. Never throws. */
export function listArtifacts(kbRoot: string, only?: { project: string; topic: string }): ArtifactInfo[] {
  const root = real(kbRoot);
  if (root === null) return [];
  const found: ArtifactInfo[] = [];
  const dirs: Array<{ project: string; topic: string }> = [];
  if (only) dirs.push(only);
  else {
    for (const project of subfolders(join(root, "projects"))) {
      for (const topic of subfolders(join(root, "projects", project, "work"))) {
        dirs.push({ project, topic });
        if (dirs.length >= MAX_WORK_DIRS) break;
      }
    }
  }
  for (const { project, topic } of dirs) {
    const dir = join(root, "projects", project, "work", topic);
    if (real(dir) !== dir) continue; // a link, or gone
    const files: string[] = [];
    walk(dir, 0, files);
    // The limit counts artifacts, not files: files that are none (an explainer's frames, say) do not crowd out the rest.
    let listed = 0;
    for (const file of files) {
      if (listed >= MAX_ARTIFACTS_PER_WORK_DIR) break;
      const artifact = classify(root, dir, file, project, topic);
      if (artifact) {
        found.push(artifact);
        listed++;
      }
    }
  }
  return found.sort((a, b) => b.modified.localeCompare(a.modified));
}

const MAX_PLACES = 500;

/**
 * The projects in the knowledge base and each one's work folders: what a
 * thread's memory can be chosen from. Names only, and only folders that are
 * really there (a link is not listed). Never throws.
 */
export function memoryPlaces(kbRoot: string): MemoryPlaces {
  const root = real(kbRoot);
  if (root === null) return { projects: [] };
  const projects = subfolders(join(root, "projects")).filter(isKbProject).slice(0, MAX_PLACES);
  return { projects: projects.map((name) => ({ name, topics: subfolders(join(root, "projects", name, "work")).filter(isKbTopic).slice(0, MAX_PLACES) })) };
}

function subfolders(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

function walk(dir: string, depth: number, out: string[]): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  // The work folder's own "explainer": only its script and a finished video can be listed (see `classify`).
  // Its pictures, frames and sound, often hundreds of files, are not looked at.
  const explainer = depth === 1 && basename(dir) === "explainer";
  // A folder the explainer-video skill made (it holds `beats.json`): its videos and notes are listed; the rest
  // (beats, timelines, stills, the scene page, the sound) is what the video was made from.
  const videoSource = entries.some((entry) => entry.name === VIDEO_SOURCE_MARK && entry.isFile());
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (out.length >= MAX_FILES_LOOKED_AT) return;
    if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
    const path = join(dir, entry.name);
    if (explainer) {
      if (entry.isFile() && (entry.name === "script.json" || entry.name.toLowerCase().endsWith(".mp4"))) out.push(path);
    } else if (videoSource) {
      if (entry.isFile() && /\.(mp4|md)$/i.test(entry.name)) out.push(path);
    } else if (entry.isDirectory()) {
      if (entry.name.toLowerCase() === "traces" || entry.name === "node_modules" || (entry.name === "audio" && basename(dir) === "explainer") || depth >= MAX_DEPTH) continue; // "explainer/audio": the spoken lines, hundreds of files that are no artifacts
      walk(path, depth + 1, out);
    } else if (entry.isFile()) out.push(path);
  }
}

function classify(root: string, dir: string, file: string, project: string, topic: string): ArtifactInfo | null {
  const rel = relative(dir, file).split(sep).join("/");
  const ext = extname(file).toLowerCase();
  let stat;
  try {
    stat = lstatSync(file);
  } catch {
    return null;
  }
  const base = { path: file, rel: relative(root, file).split(sep).join("/"), modified: stat.mtime.toISOString(), project, topic };
  const name = basename(file, extname(file));

  // A finished video whose script is gone is still worth finding: it is listed as an ordinary video (below).
  const orphanVideo = /^explainer\/[^/]+\.mp4$/i.test(rel) && !existsSync(join(dir, "explainer", "script.json"));
  if (rel.startsWith("explainer/") && !orphanVideo) {
    if (rel !== "explainer/script.json") return null; // pictures, sound and video belong to the script
    const script = readScript(file);
    const thumb = explainerThumb(file, script);
    if (thumb !== undefined) Object.assign(base, { thumb: relative(root, thumb).split(sep).join("/") });
    // An explainer counts as changed when its finished video was rendered, if that came after the script.
    if (thumb?.toLowerCase().endsWith(".mp4")) {
      try {
        const rendered = lstatSync(thumb).mtime.toISOString();
        if (rendered > base.modified) base.modified = rendered;
      } catch {
        // gone since the listing: the script's time stands
      }
    }
    const said = clip(script?.scenes[0]?.beats[0]?.text ?? "");
    return { ...base, kind: "explainer", content: "video", view: "explainer", title: script ? script.title : "Explainer", detail: script ? `${script.scenes.length} ${script.scenes.length === 1 ? "scene" : "scenes"}` : "cannot be read", ...(said !== undefined ? { summary: said } : {}) };
  }
  const kind: ArtifactKind = rel.startsWith("diagrams/") ? "diagram" : rel.startsWith("snapshots/") ? "snapshot" : rel === "problems.md" || rel === "problems-and-solutions.md" ? "problems" : "note";
  const content = artifactContentOf(ext);
  if (content === undefined) return null;
  if (ext === ".md") {
    // A checklist is counted to its end (as far as a file may be opened at all); a title is near the top.
    const head = prose(readHead(file, kind === "problems" ? MAX_ARTIFACT_TEXT_BYTES : 4096));
    const heading = /^#\s+(.+)$/m.exec(head)?.[1]?.trim();
    const title = heading ?? (rel.includes("/") || kind === "problems" ? pretty(name) : `${pretty(name)} (${topic})`);
    const summary = textSummary(head);
    const said = summary !== undefined ? { summary } : {};
    if (kind === "problems") {
      // A list item starts with "-", "*", "+" or a number ("1." or "1)").
      const solved = (head.match(/^\s*(?:[-*+]|\d+[.)]) \[[xX]\]/gm) ?? []).length;
      const open = (head.match(/^\s*(?:[-*+]|\d+[.)]) \[ \]/gm) ?? []).length;
      return { ...base, kind, content, view: "markdown", title: heading ?? "Problems and solutions", detail: `${solved} solved · ${open} open`, ...said };
    }
    return { ...base, kind, content, view: "markdown", title, ...said };
  }
  if (IMAGE.has(ext)) return { ...base, kind, content, view: "image", title: pretty(name) };
  if (ext === KB_PAGE) {
    const head = readHead(file, 16 * 1024);
    const title = htmlTitle(head) ?? basename(file);
    const summary = pageSummary(head, title);
    return { ...base, kind, content, view: "html", title, ...(summary !== undefined ? { summary } : {}) };
  }
  // A video or a sound file is played from the `/kb/` route, so only the kinds that route sends are listed.
  if ((content === "video" || content === "audio") && KB_MIME[ext] !== undefined) return { ...base, kind, content, view: content, title: pretty(name), ...(content === "video" ? { thumb: base.rel } : {}) };
  if (isText(ext) && stat.size <= MAX_ARTIFACT_TEXT_BYTES) {
    const summary = content === "code" ? codeSummary(readHead(file, 4096), ext) : content === "data" ? dataSummary(file, ext, stat.size) : textSummary(readHead(file, 4096));
    return { ...base, kind, content, view: "text", title: basename(file), ...(summary !== undefined ? { summary } : {}) };
  }
  return null;
}

// ---- what a file is, in a line ------------------------------------------------------
//
// Read from the file itself, never made up: the line under a document's title, a script's docstring or opening
// comment, a table's columns, a JSON file's keys, a page's description. A file that says nothing of itself gets none.

/** The file that marks a folder made by the explainer-video skill. */
const VIDEO_SOURCE_MARK = "beats.json";
const MAX_SUMMARY_CHARS = 200;
/** A data file larger than this is not read whole to count its keys or rows. */
const MAX_DATA_READ_BYTES = 256 * 1024;

/** One line, cut at a word near `MAX_SUMMARY_CHARS`; undefined when nothing is left. */
function clip(text: string): string | undefined {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat === "") return undefined;
  if (flat.length <= MAX_SUMMARY_CHARS) return flat;
  return `${flat.slice(0, MAX_SUMMARY_CHARS).replace(/\s+\S*$/, "")}…`;
}

/** Markdown's inline marks taken off: links keep their words, code its text, emphasis its letters. */
const plainInline = (text: string): string =>
  text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=[\s).,;:!?]|$)/g, "$1$2");

/** The first paragraph of prose in markdown or plain text: not a heading, a rule, a table, a picture or a tag. */
export function textSummary(text: string): string | undefined {
  const kept: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const skip = line === "" || /^#{1,6}(\s|$)/.test(line) || line.startsWith("<") || line.startsWith("|") || line.startsWith("![") || /^([-*_=])\1{2,}$/.test(line);
    if (skip) {
      if (kept.length > 0) break;
      continue;
    }
    kept.push(line.replace(/^>\s?/, "").replace(/^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, ""));
    if (kept.join(" ").length > MAX_SUMMARY_CHARS) break;
  }
  return clip(plainInline(kept.join(" ")));
}

/** The first paragraph of a comment's text, without doc tags ("@param …"). */
function commentSummary(text: string): string | undefined {
  const paragraph = text
    .split(/\n\s*\n/)
    .map((part) => part.split("\n").filter((line) => !/^\s*@\w/.test(line)).join(" "))
    .find((part) => part.trim() !== "");
  return paragraph === undefined ? undefined : clip(paragraph);
}

const HASH_COMMENTS = new Set([".py", ".sh", ".rb"]);
const DASH_COMMENTS = new Set([".sql"]);

/** What a script says of itself first: a Python docstring, a block comment, or the opening line comments. */
export function codeSummary(head: string, ext: string): string | undefined {
  const lines = head.split("\n");
  let at = 0;
  // A shebang, an encoding line, "use strict", a tool's directive and blank lines say nothing about the file.
  const preamble = (line: string) => line === "" || line.startsWith("#!") || /^#.*coding[:=]/.test(line) || /^["']use strict["'];?$/.test(line) || /^\/\/\s*(@ts-|eslint|biome-ignore|prettier-ignore)/.test(line);
  while (at < lines.length && preamble((lines[at] ?? "").trim())) at++;
  const rest = lines.slice(at).join("\n");
  if (ext === ".py") {
    const doc = /^[rRuU]?("""|''')([\s\S]*?)(?:\1|$)/.exec(rest);
    if (doc?.[2] !== undefined) return commentSummary(doc[2]);
  }
  if (rest.startsWith("/*")) {
    const end = rest.indexOf("*/");
    const body = rest.slice(2, end === -1 ? undefined : end).replace(/^\*+/, "");
    return commentSummary(body.split("\n").map((line) => line.replace(/^\s*\*+ ?/, "")).join("\n"));
  }
  const marker = HASH_COMMENTS.has(ext) ? "#" : DASH_COMMENTS.has(ext) ? "--" : "//";
  const comment: string[] = [];
  for (const line of lines.slice(at)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith(marker)) break;
    comment.push(trimmed.slice(marker.length).replace(/^\/?\s?/, ""));
  }
  return comment.length > 0 ? commentSummary(comment.join("\n")) : undefined;
}

/** A list of names, the first few and how many more. */
function someNames(names: readonly string[], shown = 5): string {
  return names.length <= shown ? names.join(", ") : `${names.slice(0, shown).join(", ")}, …`;
}

const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`;

/** The shape of a data file: a JSON file's keys or items, a table's columns and rows, a YAML file's keys. */
export function dataSummary(file: string, ext: string, size: number): string | undefined {
  if (ext === ".json") {
    if (size > MAX_DATA_READ_BYTES) return undefined;
    let value: unknown;
    try {
      value = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return undefined;
    }
    if (Array.isArray(value)) {
      const first: unknown = value[0];
      const keys = typeof first === "object" && first !== null && !Array.isArray(first) ? Object.keys(first) : [];
      return keys.length > 0 ? `${plural(value.length, "item")}, each with ${someNames(keys)}` : plural(value.length, "item");
    }
    if (typeof value === "object" && value !== null) {
      const keys = Object.keys(value);
      return keys.length === 0 ? "Empty" : `${plural(keys.length, "key")}: ${someNames(keys)}`;
    }
    return undefined;
  }
  if (ext === ".csv" || ext === ".tsv") {
    const whole = size <= MAX_DATA_READ_BYTES;
    const text = whole ? readHead(file, size) : readHead(file, 8192);
    const lines = text.split(/\r?\n/).filter((line) => line.trim() !== "");
    const header = lines[0];
    if (header === undefined) return undefined;
    const columns = header.split(ext === ".tsv" ? "\t" : ",").map((cell) => cell.trim().replace(/^"(.*)"$/, "$1"));
    const rows = whole ? plural(lines.length - 1, "row") : "many rows";
    return `${plural(columns.length, "column")} (${someNames(columns)}) · ${rows}`;
  }
  if (ext === ".yaml" || ext === ".yml") {
    const keys = [...readHead(file, 8192).matchAll(/^([A-Za-z_][\w.-]*)\s*:/gm)].map((match) => match[1] ?? "");
    return keys.length > 0 ? `Keys: ${someNames(keys)}` : undefined;
  }
  return undefined;
}

/** Text inside HTML, without its tags and the common entities. */
const htmlText = (html: string): string =>
  html
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&middot;/g, "·");

/** What a page says it is: its description, else its first heading (when that is not its title), else its first paragraph. */
export function pageSummary(head: string, title: string): string | undefined {
  const body = head.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, "");
  const meta = /<meta\s[^>]*name=["']description["'][^>]*>/i.exec(body)?.[0];
  const description = meta === undefined ? undefined : /content=(?:"([^"]*)"|'([^']*)')/i.exec(meta);
  // A page filled in by its own script has placeholders ("{{p.hook}}") where its words will be: those say nothing.
  const words = (html: string | undefined) => {
    const text = clip(htmlText(html ?? ""));
    return text === undefined || text.includes("{{") ? undefined : text;
  };
  const fromMeta = words(description?.[1] ?? description?.[2]);
  if (fromMeta !== undefined) return fromMeta;
  const heading = words(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(body)?.[1]);
  if (heading !== undefined && heading.toLowerCase() !== title.toLowerCase()) return heading;
  return words(/<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(body)?.[1]);
}

/** What an explainer is shown by in a list: its finished video when there is one, else the first scene picture that is there. */
function explainerThumb(scriptFile: string, script: ExplainerScript | null): string | undefined {
  const dir = join(scriptFile, "..");
  const plain = (path: string): boolean => {
    try {
      return lstatSync(path).isFile(); // not a link
    } catch {
      return false;
    }
  };
  try {
    const video = readdirSync(dir).sort().find((name) => name.toLowerCase().endsWith(".mp4") && !name.startsWith("."));
    if (video !== undefined && plain(join(dir, video))) return join(dir, video);
  } catch {
    // no listing: no video
  }
  for (const scene of script?.scenes ?? []) if (scene.image !== undefined && plain(join(dir, scene.image))) return join(dir, scene.image);
  return undefined;
}

/**
 * Markdown without its front matter and fenced code blocks: what is left is
 * where a title or a checklist can be. A "# comment" in a shell example is no
 * heading, and a "- [ ]" in a code sample is no problem. A block still open
 * at the end (the text was cut there) is dropped too.
 */
function prose(markdown: string): string {
  const lines = markdown.split("\n");
  const kept: string[] = [];
  let index = 0;
  if (lines[0]?.trimEnd() === "---") {
    const end = lines.findIndex((line, at) => at > 0 && /^(?:---|\.\.\.)\s*$/.test(line));
    index = end === -1 ? lines.length : end + 1;
  }
  let fence: string | null = null; // the marker that opened the block we are in: its closing one is at least as long
  for (; index < lines.length; index++) {
    const line = lines[index] ?? "";
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence === null) {
      if (marker !== undefined) fence = marker;
      else kept.push(line);
    } else if (marker !== undefined && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = null;
  }
  return kept.join("\n");
}

/** What a page calls itself in `<title>`, when it does. */
function htmlTitle(head: string): string | undefined {
  const title = /<title[^>]*>([^<]{1,200})<\/title>/i.exec(head)?.[1]?.replace(/\s+/g, " ").trim();
  return title === undefined || title === "" ? undefined : title.replace(/&amp;/g, "&").replace(/&middot;/g, "·");
}

/** "data-flow" → "Data flow". */
function pretty(name: string): string {
  const words = name.replace(/[-_]+/g, " ").trim();
  return words === "" ? name : words.charAt(0).toUpperCase() + words.slice(1);
}

function readHead(file: string, bytes: number): string {
  try {
    const fd = openSync(file, "r");
    try {
      const buffer = Buffer.alloc(bytes);
      return buffer.subarray(0, readSync(fd, buffer, 0, bytes, 0)).toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
}

// ---- the explainer --------------------------------------------------------------

function readScript(file: string): ExplainerScript | null {
  try {
    if (statSync(file).size > MAX_ARTIFACT_TEXT_BYTES) return null;
    const parsed = parseExplainerScript(JSON.parse(readFileSync(file, "utf8")));
    return parsed.ok ? parsed.script : null;
  } catch {
    return null;
  }
}

export interface ExplainerOnDisk {
  dir: string;
  script: ExplainerScript | null;
  problem?: string;
  /** Spoken lines that exist: file name and length, by `<scene>.<beat>`. */
  audio: Record<string, { file: string; seconds: number }>;
  video?: string;
}

/** The `audio/timeline.json` of an explainer: which lines were spoken, from what text, and how long each is. */
export interface AudioTimeline {
  voice: string;
  lines: Record<string, { seconds: number; text: string }>;
}

export function readTimeline(explainerDir: string): AudioTimeline {
  try {
    const value: unknown = JSON.parse(readFileSync(join(explainerDir, "audio", "timeline.json"), "utf8"));
    if (typeof value !== "object" || value === null) return { voice: "", lines: {} };
    const record = value as Record<string, unknown>;
    const lines: AudioTimeline["lines"] = {};
    for (const [id, entry] of Object.entries(typeof record["lines"] === "object" && record["lines"] !== null ? record["lines"] : {})) {
      const line = entry as Record<string, unknown> | null;
      if (/^[a-z0-9-]+\.\d+$/.test(id) && line && typeof line["seconds"] === "number" && line["seconds"] > 0 && Number.isFinite(line["seconds"]) && typeof line["text"] === "string") lines[id] = { seconds: line["seconds"], text: line["text"] };
    }
    return { voice: typeof record["voice"] === "string" ? record["voice"] : "", lines };
  } catch {
    return { voice: "", lines: {} };
  }
}

/** What is spoken for a line. */
export const spokenText = (beat: { text: string; say?: string }): string => beat.say ?? beat.text;

export function readExplainer(dir: string): ExplainerOnDisk {
  const explainerDir = join(dir, "explainer");
  const file = join(explainerDir, "script.json");
  const result: ExplainerOnDisk = { dir: explainerDir, script: null, audio: {} };
  // A link in place of the folder or of its sound would lead reading and, worse, narration out of the knowledge base.
  if (isLink(explainerDir) || isLink(join(explainerDir, "audio"))) return { ...result, problem: "The explainer folder, or its audio folder, is a link. Pi Desk does not follow it." };
  if (!existsSync(file)) return result;
  try {
    if (lstatSync(file).isSymbolicLink() || statSync(file).size > MAX_ARTIFACT_TEXT_BYTES) return { ...result, problem: "script.json is too large, or is a link." };
    const parsed = parseExplainerScript(JSON.parse(readFileSync(file, "utf8")));
    if (!parsed.ok) return { ...result, problem: parsed.problem };
    result.script = parsed.script;
  } catch {
    return { ...result, problem: "script.json is not valid JSON." };
  }
  const timeline = readTimeline(explainerDir);
  for (const scene of result.script.scenes) {
    scene.beats.forEach((beat, index) => {
      const id = `${scene.id}.${index + 1}`;
      const line = timeline.lines[id];
      // A line whose text changed since it was spoken is silent until narration is built again.
      if (line && line.text === spokenText(beat) && existsSync(join(explainerDir, "audio", `${id}.wav`))) result.audio[id] = { file: `audio/${id}.wav`, seconds: line.seconds };
    });
  }
  try {
    const video = readdirSync(explainerDir).find((name) => name.toLowerCase().endsWith(".mp4") && !name.startsWith("."));
    if (video !== undefined) result.video = video;
  } catch {
    // no folder listing, no video
  }
  return result;
}

export function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}
