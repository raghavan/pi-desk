/**
 * What a tool card says, worked out from state. Pure functions, no React:
 * the components only arrange what these return. Java analogy: a presenter
 * (or a DTO mapper) between the domain model and the template.
 */
import { describeRule } from "../../pi-extension/internet.ts";
import { DEFAULT_CHOICES } from "../../shared/permission-wire.ts";
import type { GateDecision, PermissionChoice } from "../../shared/permission-wire.ts";
import type { AssistantStatus, PermissionRequest, ToolRun } from "../../shared/state/app-state.ts";
import { splitLines } from "./diff.ts";
import { isRecord } from "../../shared/is-record.ts";

// ---- status ---------------------------------------------------------------

export type ToolPhase =
  /** The model is still writing the call's arguments. */
  | "preparing"
  /** The call is complete and Pi has not started it yet. */
  | "queued"
  /** Pi is holding the call until the user answers the permission question. */
  | "asking"
  | "running"
  | "done"
  | "error"
  | "interrupted"
  /** The run ended without this call ever starting. */
  | "skipped";

/**
 * @param live true when this message is the newest one and a run is in progress —
 *             only then can a call without a result still be about to start.
 */
export function toolPhase(run: ToolRun | undefined, messageStatus: AssistantStatus, live: boolean, asking = false): ToolPhase {
  if (asking && (run === undefined || run.status === "running")) return "asking";
  if (run) return run.status;
  if (messageStatus === "streaming") return "preparing";
  if (messageStatus === "complete" && live) return "queued";
  return "skipped";
}

export const PHASE_LABEL: Record<ToolPhase, string> = {
  preparing: "writing the call",
  queued: "waiting to start",
  asking: "needs your permission",
  running: "running",
  done: "done",
  error: "failed",
  interrupted: "interrupted",
  skipped: "did not run",
};

// ---- permission -------------------------------------------------------------

export interface PermissionPrompt {
  /** One line: what Pi wants to do. */
  question: string;
  /** The exact thing being approved: the whole command, or the absolute path. */
  subject: string;
  /** Every command the answer is for, in order, when the question is about several; else just `subject`. */
  subjects: string[];
  /** Why it is being asked, when that needs saying. Empty otherwise. */
  note: string;
  /** Button labels. Each says precisely what it grants. */
  choices: ReadonlyArray<{ choice: PermissionChoice; label: string }>;
}

export function permissionPrompt(request: PermissionRequest): PermissionPrompt {
  const prompt = promptFor(request);
  return { ...prompt, subjects: prompt.subjects.length > 0 ? prompt.subjects : [prompt.subject] };
}

function promptFor(request: PermissionRequest): Omit<PermissionPrompt, "subjects"> & { subjects: string[] } {
  // One question can be about several commands of the same step: every answer but "one by one" is then for all of them.
  const subjects = request.also !== undefined && request.also.length > 0 ? [request.command ?? "", ...request.also] : [];
  const n = subjects.length;
  const offered = request.choices ?? DEFAULT_CHOICES;
  const choices = (labels: Partial<Record<PermissionChoice, string>>) =>
    offered.flatMap((choice) => {
      const label = labels[choice];
      return label === undefined ? [] : [{ choice, label }];
    });
  if (request.kind === "internet") {
    const names = request.names ?? [];
    const rules = request.rules ?? [];
    // What "always" covers: the program and subcommand ("npm install …"), or this one command when that is all that can be said.
    const exact = rules.some((rule) => rule.startsWith("="));
    const covered = exact ? (n > 0 ? `these ${n} exact commands` : "this exact command") : listOf(rules.map(describeRule));
    return {
      subjects,
      question: n > 0 ? `Pi wants to run these ${n} commands, which reach the internet:` : request.publish ? "Pi wants to run this command, which can send things to the internet:" : "Pi wants to run this command, which reaches the internet:",
      subject: request.command ?? "",
      note:
        (n > 0 ? "One answer for all of them. Each runs only as written here." : names.length > 0 ? `Reaches the internet: ${listOf(names)}.` : "Pi asked for the internet for this command.") +
        (request.publish ? " A command that can send things out is asked about every time." : ""),
      choices: choices({
        once: n > 0 ? `Allow all ${n} once` : "Allow once",
        project: `Always allow ${covered} in this project`,
        all: "Always, in all projects",
        each: "Decide one by one",
        deny: n > 0 ? `Deny all ${n}` : "Deny",
      }),
    };
  }
  if (request.kind === "folder") {
    const write = request.toolName === "write" || request.toolName === "edit";
    return {
      subjects,
      question: write ? "Pi wants to change a file outside this conversation's folders. Allow this folder?" : "Pi wants to read outside this conversation's folders. Allow this folder?",
      subject: request.folder ?? "",
      note: `For ${request.path ?? "a path in it"}. Allowing adds the folder to this conversation: Pi can then work anywhere in it without asking, until you remove it.`,
      choices: choices({ folder: write ? "Allow folder" : "Allow folder, read and change", "folder-read": "Allow reading only", deny: "Deny" }),
    };
  }
  if (request.kind === "command") {
    return {
      subjects,
      question: n > 0 ? `Pi wants to run these ${n} commands:` : "Pi wants to run this command:",
      subject: request.command ?? "",
      note: n > 0 ? "One answer for all of them. Each runs only as written here." : "",
      choices: choices({
        once: n > 0 ? `Allow all ${n} once` : "Allow once",
        session: n > 0 ? `Allow these ${n} exact commands for the session` : "Allow this exact command for the session",
        each: "Decide one by one",
        deny: n > 0 ? `Deny all ${n}` : "Deny",
      }),
    };
  }
  return {
    subjects,
    question: request.toolName === "write" ? "Pi wants to write this file:" : "Pi wants to change this file:",
    subject: request.path ?? "",
    note: "",
    choices: choices({ once: "Allow once", session: "Allow all file changes in this project for the session", deny: "Deny" }),
  };
}

/** Decisions that mean the user answered a question about the call. */
const ANSWERED: readonly GateDecision[] = ["once", "session", "project", "all", "folder", "folder-read", "denied"];

/**
 * Where a question stands among the calls of one step, so that a question which takes the place of the one
 * just answered is not mistaken for the same one still open. `permission` is each call's decision so far
 * (`undefined` before it has one), `started` whether the call has begun; `at` is the call being asked about, and
 * `covered` how many of the waiting calls the question itself is also about (they will not ask).
 * Empty when it is the only one.
 */
export function questionPlace(calls: ReadonlyArray<{ permission: GateDecision | undefined; started: boolean }>, at: number, covered = 0): string {
  const answered = calls.filter((call, index) => index !== at && call.permission !== undefined && ANSWERED.includes(call.permission)).length;
  const waiting = Math.max(0, calls.filter((call, index) => index !== at && !call.started && call.permission === undefined).length - covered);
  const behind = waiting === 0 ? "" : `${waiting} more ${plural(waiting, "call")} ${waiting === 1 ? "waits" : "wait"} behind ${answered > 0 ? "it" : "this one"} and may ask too.`;
  if (answered > 0) return `A new question: you answered ${answered} other${answered === 1 ? "" : "s"} in this step, and this one is different.${behind === "" ? "" : ` ${behind}`}`;
  return behind;
}

/** "a", "a and b", "a, b and c". */
function listOf(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** A remark on a finished or refused call: on whose authority. Empty when nobody had to decide. */
export function permissionRemark(decision: GateDecision | undefined): string {
  switch (decision) {
    case "once":
      return "You allowed this once.";
    case "session":
      return "You allowed this for the session.";
    case "standing":
      return "Allowed without asking, under your earlier answer for this session.";
    case "project":
      return "You allowed this, and saved that for this project.";
    case "all":
      return "You allowed this, and saved that for all projects.";
    case "auto":
      return "Changed without asking.";
    case "local":
      return "Ran without asking, with the internet off.";
    case "saved":
      return "Ran with the internet without asking, under an answer you saved.";
    case "outside":
      return "Outside this thread's folders. Read without asking: read anywhere is on.";
    case "folder":
      return "You added this folder to the conversation.";
    case "folder-read":
      return "You added this folder to the conversation, for reading only.";
    case "denied":
      return "You denied this.";
    case "blocked":
      return "Blocked by Pi Desk's rules. You were not asked.";
    case undefined:
      return "";
  }
}

// ---- what the call is -------------------------------------------------------

export type ToolKind = "read" | "list" | "search" | "shell" | "edit" | "write" | "other";

export interface CallSummary {
  kind: ToolKind;
  /** The main argument: a path, a pattern, a command. */
  target: string;
  /** Secondary arguments, already worded ("lines 10–29", "in src"). */
  note: string;
}

/** Describe a call in one line. `args` comes from the model, so nothing about its shape is assumed. */
export function summarizeCall(name: string, args: unknown, cwd: string): CallSummary {
  const a = isRecord(args) ? args : {};
  const path = (key = "path") => (typeof a[key] === "string" ? displayPath(a[key], cwd) : "");
  switch (name) {
    case "read":
      return { kind: "read", target: path(), note: lineRange(a["offset"], a["limit"]) };
    case "ls":
      return { kind: "list", target: path() || ".", note: "" };
    case "find":
      return { kind: "search", target: str(a["pattern"]), note: path() ? `in ${path()}` : "" };
    case "grep": {
      const notes = [path() ? `in ${path()}` : "", typeof a["glob"] === "string" ? `files ${a["glob"]}` : ""];
      return { kind: "search", target: JSON.stringify(str(a["pattern"])), note: notes.filter(Boolean).join(", ") };
    }
    case "bash": {
      const lines = splitLines(str(a["command"]));
      return { kind: "shell", target: lines[0] ?? "", note: lines.length > 1 ? `+${lines.length - 1} more ${plural(lines.length - 1, "line")}` : "" };
    }
    case "edit": {
      const count = Array.isArray(a["edits"]) ? a["edits"].length : 0;
      return { kind: "edit", target: path(), note: count > 1 ? `${count} changes` : "" };
    }
    case "write": {
      const count = splitLines(str(a["content"])).length;
      return { kind: "write", target: path(), note: `${count} ${plural(count, "line")}` };
    }
    case "kb_search": {
      const query = str(a["query"]);
      const project = str(a["project"]);
      return { kind: "search", target: query === "" ? (project === "" ? "projects" : `files of ${project}`) : JSON.stringify(query), note: `in ${project === "" || query === "" ? "the knowledge base" : `the knowledge base, ${project}`}` };
    }
    case "kb_read":
      return { kind: "read", target: str(a["file"]), note: `knowledge base${lineRange(a["offset"], a["limit"]) ? `, ${lineRange(a["offset"], a["limit"])}` : ""}` };
    default:
      return { kind: "other", target: args === undefined ? "" : clip(JSON.stringify(args), 120), note: "" };
  }
}

/** Show a path relative to the project folder when it is inside it; otherwise as given. */
export function displayPath(path: string, cwd: string): string {
  if (cwd === "" || cwd === "/") return path;
  const root = cwd.endsWith("/") ? cwd.slice(0, -1) : cwd;
  if (path === root) return ".";
  return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
}

function lineRange(offset: unknown, limit: unknown): string {
  const from = typeof offset === "number" && offset > 0 ? offset : undefined;
  const count = typeof limit === "number" && limit > 0 ? limit : undefined;
  if (from !== undefined && count !== undefined) return `lines ${from}–${from + count - 1}`;
  if (from !== undefined) return `from line ${from}`;
  if (count !== undefined) return `first ${count} ${plural(count, "line")}`;
  return "";
}

// ---- what came back ---------------------------------------------------------

/** Kinds whose result text is only a confirmation ("Successfully wrote…"); counting its lines says nothing. */
const RESULT_IS_CONFIRMATION: ReadonlySet<ToolKind> = new Set(["edit", "write"]);

/** A short remark for the card's header once the tool has finished: size of the result, exit code, time taken. */
export function resultNote(run: ToolRun | undefined, kind: ToolKind): string {
  if (!run || run.status === "running") return "";
  const notes: string[] = [];
  const lines = run.truncation ? run.truncation.totalLines : splitLines(run.output).length;
  if (run.status === "done" && lines > 0 && !RESULT_IS_CONFIRMATION.has(kind)) notes.push(`${lines} ${plural(lines, "line")}`);
  if (run.images > 0) notes.push(`${run.images} ${plural(run.images, "image")}`);
  if (run.exitCode !== undefined && run.exitCode !== 0) notes.push(`exit ${run.exitCode}`);
  if (run.durationMs !== undefined && run.durationMs >= 1000) notes.push(formatDuration(run.durationMs));
  return notes.join(" · ");
}

/**
 * A shell command that ran to its end and returned a non-zero exit code.
 *
 * Pi reports that as an error, and for the model it is one. For the reader it
 * often is not: `grep` that found nothing, `ls` of a name that may not exist,
 * `test -f`. The card shows such a run as what it is ("exit 1"), without the
 * red of a tool that failed. A command that did not run to its end (denied,
 * blocked, timed out, stopped) is not this, and stays "failed".
 */
export interface ShellExit {
  code: number;
  /** The output without Pi's closing "Command exited with code N", which the card's status now says. */
  output: string;
}

/** Pi's closing line, and after it whatever Pi Desk added for the model (see `NO_INTERNET_HINT`). */
const EXIT_LINE = /(^|\n)Command exited with code (\d+)(\[Pi Desk\][\s\S]*)?$/;

export function shellExit(run: ToolRun | undefined, kind: ToolKind): ShellExit | null {
  if (!run || kind !== "shell" || run.status !== "error") return null;
  if (run.permission === "denied" || run.permission === "blocked") return null;
  const match = EXIT_LINE.exec(run.output);
  if (match) {
    const output = [run.output.slice(0, match.index).trimEnd(), match[3] ?? ""].filter((part) => part !== "").join("\n\n");
    return { code: Number(match[2]), output };
  }
  // The end of a very long output is not kept, and the line with it; the code may still have come separately.
  return run.exitCode !== undefined && run.exitCode !== 0 ? { code: run.exitCode, output: run.output } : null;
}

/** The right-hand status of a card: what happened, in words. */
export function statusText(phase: ToolPhase, run: ToolRun | undefined, kind: ToolKind): string {
  const note = resultNote(run, kind);
  if (phase === "done") return note;
  const exit = phase === "error" ? shellExit(run, kind) : null;
  if (exit) return [`exit ${exit.code}`, run?.durationMs !== undefined && run.durationMs >= 1000 ? formatDuration(run.durationMs) : ""].filter(Boolean).join(" · ");
  if (phase === "error" && run?.permission === "denied") return "denied";
  if (phase === "error" && run?.permission === "blocked") return "blocked";
  return phase === "error" || phase === "interrupted" ? [PHASE_LABEL[phase], note].filter(Boolean).join(" · ") : PHASE_LABEL[phase];
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)} s`;
  return `${Math.floor(seconds / 60)} min ${Math.round(seconds % 60)} s`;
}

/** How many lines of output a card shows before the reader asks for more. */
export const PREVIEW_LINES: Record<ToolKind, number> = {
  read: 0, // the file is in your editor; the card only confirms what was read
  list: 8,
  search: 8,
  shell: 12,
  edit: 0, // the diff is the result
  write: 0,
  other: 8,
};

export interface Excerpt {
  lines: string[];
  /** Lines left out. */
  hidden: number;
  /** Which end is shown. */
  keep: "head" | "tail";
}

/**
 * The part of an output to show while collapsed. A shell command keeps its
 * tail (the newest output is what you watch); everything else keeps its head.
 */
export function excerpt(output: string, limit: number, keep: "head" | "tail"): Excerpt {
  const lines = splitLines(output);
  if (lines.length <= limit) return { lines, hidden: 0, keep };
  return { lines: keep === "head" ? lines.slice(0, limit) : lines.slice(lines.length - limit), hidden: lines.length - limit, keep };
}

// ---- helpers ----------------------------------------------------------------

export function plural(count: number, word: string): string {
  return count === 1 ? word : `${word}s`;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
