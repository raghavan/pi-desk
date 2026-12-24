/**
 * Questions the reader asks the server, and the answers.
 *
 * These are queries, not events: "where is this defined?" is asked once and
 * answered once, and the answer changes nothing in the session. So they do
 * not go through the shared reducer and the event log. They travel on the
 * same socket as a request with an id and get exactly one reply.
 * Java analogy: a plain request/response call next to an event stream — the
 * read side of CQRS, if you like, kept apart from the write side.
 *
 * Positions are 1-based lines and columns counted in UTF-16 code units, which
 * is what the Monaco editor uses. The language server counts from 0; the
 * conversion happens in one place, on the server.
 */

import type { ArchivedConversation, ArchivedThread, ArtifactInfo, ExplainerAnswer, MemoryPlaces, OverviewAnswer } from "./hub.ts";
import type { Receipt } from "./receipt.ts";

export interface CodePosition {
  line: number;
  column: number;
}

/** A place in a file. `path` is absolute. */
export interface CodeLocation extends CodePosition {
  path: string;
  endLine: number;
  endColumn: number;
}

export type Query =
  /** Every file of the project, as paths relative to the project folder. */
  | { type: "files" }
  /** The sessions Pi has stored for this project, newest first. */
  | { type: "sessions" }
  /** The models that can be chosen, and the thinking levels of the current one. */
  | { type: "models" }
  /** The model new threads start on (Pi Desk's settings, not the thread's). */
  | { type: "default_model" }
  /** The thread shown: its context, memory files, folders and artifacts. */
  | { type: "overview" }
  /** How far the work of the thread shown got: changed, checked, merged, running. Null when it changed no files. */
  | { type: "receipt" }
  /** Artifacts in the knowledge base: the thread's own, or all of them. */
  | { type: "artifacts"; scope: "thread" | "all" }
  /** The text of an artifact (markdown, JSON, …). `path` is absolute, inside the knowledge base. */
  | { type: "artifact"; path: string }
  /** An explainer: the thread's own, or the one whose `script.json` is at `rel` in the knowledge base. */
  | { type: "explainer"; rel?: string }
  /** The knowledge base's projects and their work folders: where a thread's memory can be kept. */
  | { type: "memory_places" }
  /** Archived threads whose title, work folder or your own messages hold every word of `text` (all of them for ""), newest first. */
  | { type: "archived_threads"; text: string }
  /** What was said in an archived thread, read only. */
  | { type: "archived_conversation"; threadId: string }
  /** The text of one of the memory files of the thread shown (an AGENTS.md, a project note). `path` is one the overview listed. */
  | { type: "memory_file"; path: string }
  /** The text of a file. `path` may be relative to the project folder. */
  | { type: "file"; path: string }
  | { type: "preview_image"; path: string }
  /** The classes, functions and other named things in a file. */
  | { type: "outline"; path: string }
  | ({ type: "definition"; path: string } & CodePosition)
  | ({ type: "references"; path: string } & CodePosition)
  | ({ type: "hover"; path: string } & CodePosition);

export interface FileAnswer {
  /** Absolute, normalized. Use this, not what was asked for, in later questions. */
  path: string;
  /** Relative to the project folder when inside it; otherwise the absolute path. */
  displayPath: string;
  text: string;
  /** True when the language server can answer navigation questions about this file. */
  navigable: boolean;
}

export interface SessionSummary {
  /** The session file. Quoted back to switch to it. */
  path: string;
  id: string;
  name?: string;
  /** ISO time of the last change. */
  modified: string;
  messageCount: number;
  /** The start of the first thing you asked, as a reminder of what the session was about. */
  firstMessage: string;
  current: boolean;
}

export interface ModelChoice {
  provider: string;
  id: string;
  name: string;
  contextWindow: number;
  current: boolean;
}

export interface ModelsAnswer {
  models: ModelChoice[];
  /** Thinking levels the current model supports. */
  thinkingLevels: string[];
}

export interface OutlineItem extends CodePosition {
  name: string;
  /** "class", "function", "method", … in words. */
  kind: string;
  /** 0 for top level, 1 for a member of that, and so on. */
  depth: number;
}

export interface ReferenceHit extends CodeLocation {
  displayPath: string;
  /** The text of that line, trimmed. */
  preview: string;
}

/** The type of the answer for each kind of question. */
export interface Answers {
  files: string[];
  sessions: SessionSummary[];
  models: ModelsAnswer;
  /** `model` null: Pi's own default. `fromEnv`: `PI_DESK_DEFAULT_MODEL` sets it, and the page cannot change it. */
  default_model: { model: string | null; fromEnv: boolean };
  file: FileAnswer;
  preview_image: { ref: string };
  outline: OutlineItem[];
  definition: CodeLocation[];
  references: ReferenceHit[];
  /** Type and documentation as plain text, or null when there is nothing to say. */
  hover: string | null;
  overview: OverviewAnswer;
  receipt: { receipt: Receipt | null; finishedAt?: string };
  artifacts: ArtifactInfo[];
  artifact: { path: string; text: string };
  explainer: ExplainerAnswer;
  memory_places: MemoryPlaces;
  memory_file: { path: string; text: string };
  archived_threads: ArchivedThread[];
  archived_conversation: ArchivedConversation;
}

export type AnswerFor<Q extends Query> = Answers[Q["type"]];

const MAX_PATH_CHARS = 4096;
const MAX_SEARCH_CHARS = 200;

/** Validate a question from the browser. Returns `null` for anything unexpected. */
export function parseQuery(value: unknown): Query | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (v["type"] === "files" || v["type"] === "sessions" || v["type"] === "models" || v["type"] === "default_model" || v["type"] === "overview" || v["type"] === "receipt" || v["type"] === "memory_places") return { type: v["type"] };
  if (v["type"] === "archived_threads") return typeof v["text"] === "string" && v["text"].length <= MAX_SEARCH_CHARS ? { type: "archived_threads", text: v["text"] } : null;
  if (v["type"] === "archived_conversation") return typeof v["threadId"] === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(v["threadId"]) ? { type: "archived_conversation", threadId: v["threadId"] } : null;
  if (v["type"] === "artifacts") return v["scope"] === "thread" || v["scope"] === "all" ? { type: "artifacts", scope: v["scope"] } : null;
  if (v["type"] === "explainer") {
    const rel = v["rel"];
    if (rel === undefined) return { type: "explainer" };
    return typeof rel === "string" && rel !== "" && rel.length <= MAX_PATH_CHARS ? { type: "explainer", rel } : null;
  }
  const path = v["path"];
  if (typeof path !== "string" || path === "" || path.length > MAX_PATH_CHARS) return null;
  switch (v["type"]) {
    case "file":
    case "preview_image":
    case "outline":
    case "artifact":
    case "memory_file":
      return { type: v["type"], path };
    case "definition":
    case "references":
    case "hover": {
      const { line, column } = v;
      if (!isPositiveInt(line) || !isPositiveInt(column)) return null;
      return { type: v["type"], path, line, column };
    }
    default:
      return null;
  }
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 10_000_000;
}
