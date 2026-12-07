/**
 * The messages the permission gate (inside Pi) and this app exchange.
 *
 * The gate is a Pi extension, and an extension can only talk to the outside
 * through Pi's dialog calls, which carry plain strings: `ui.select(title,
 * options)` to ask, `ui.setStatus(key, text)` to report. So the structured
 * data travels as JSON inside those strings, with a versioned prefix. Both
 * ends use this module; nothing else knows the encoding.
 *
 * Java analogy: a small wire format with a magic number, shared by client and
 * server in one jar, tunnelled through a channel that only carries strings.
 */

/**
 * The gate announces itself with `setStatus(GATE_STATUS_KEY, GATE_READY)` when
 * a session starts. The app does not accept prompts until it has seen this:
 * if the extension failed to load, Pi would otherwise run tools with nothing
 * in front of them.
 */
export const GATE_STATUS_KEY = "pi-desk/gate";
export const GATE_READY = "ready/1";

/**
 * What the user can answer. These exact strings are the `select` options.
 *  - `once`: this one call.
 *  - `session`: this and similar calls until the session ends (asked in "ask every time" mode).
 *  - `project`, `all`: this internet command from now on, in this project or in every project. Saved to disk.
 */
export const PERMISSION_CHOICES = ["once", "session", "project", "all", "deny"] as const;
export type PermissionChoice = (typeof PERMISSION_CHOICES)[number];

/** The answers offered when a question does not say which it offers. */
export const DEFAULT_CHOICES: readonly PermissionChoice[] = ["once", "session", "deny"];

export function isPermissionChoice(value: unknown): value is PermissionChoice {
  return typeof value === "string" && (PERMISSION_CHOICES as readonly string[]).includes(value);
}

/** `ask`: every file change and command is put to the user. `auto-local`: only what reaches the internet is. */
export type PermissionMode = "ask" | "auto-local";

export function isPermissionMode(value: unknown): value is PermissionMode {
  return value === "ask" || value === "auto-local";
}

/** Whether a saved "always allow" holds in one project or in all of them. */
export type RuleScope = "project" | "all";

/**
 * `change`: write or edit a file in the project. `command`: run a shell command.
 * `internet`: run a shell command that reaches the internet, in "auto-approve local" mode.
 * `folder`: let the thread use one more folder, because a file tool needs a place outside its folders.
 *   The answer `session` adds `path` to the thread with `access`; nothing else is granted.
 */
export type PermissionKind = "change" | "command" | "internet" | "folder";

/**
 * A question from the gate. `path` and `command` are exactly what will run if
 * the answer is yes — the gate has already checked them and hands the same
 * values to the tool.
 */
export interface PermissionAsk {
  toolCallId: string;
  toolName: string;
  kind: PermissionKind;
  /** Absolute path of the file to change (kind "change"). */
  path?: string;
  /** The whole shell command (kinds "command" and "internet"). */
  command?: string;
  /** The answers offered, in order. Absent: `DEFAULT_CHOICES`. */
  choices?: PermissionChoice[];
  /** Kind "internet": the command can send things out, so the answer cannot be saved. */
  publish?: boolean;
  /** Kind "internet": what in the command reaches the internet ("npm install"). Empty when the model asked for the internet itself. */
  names?: string[];
  /** Kind "internet": what a `project` or `all` answer saves (see `internet.ts`). */
  rules?: string[];
  /** Kind "folder": the file the tool wanted, inside `path`. */
  file?: string;
  /** Kind "folder": what the folder is added for: `read` for a reading tool, `write` for a change. */
  access?: "read" | "write";
}

const ASK_PREFIX = "pi-desk/ask/1 ";

export function encodeAsk(ask: PermissionAsk): string {
  return ASK_PREFIX + JSON.stringify(ask);
}

/** Returns `null` for anything that is not a well-formed question from the gate. */
export function decodeAsk(title: unknown): PermissionAsk | null {
  const value = parseAfter(ASK_PREFIX, title);
  if (!value) return null;
  const { toolCallId, toolName, kind, path, command } = value;
  if (typeof toolCallId !== "string" || toolCallId === "" || typeof toolName !== "string") return null;
  let choices: { choices?: PermissionChoice[] } = {};
  if (value["choices"] !== undefined) {
    const given = value["choices"];
    // A question must at least offer a way to say no.
    if (!Array.isArray(given) || !given.every(isPermissionChoice) || !given.includes("deny")) return null;
    choices = { choices: [...new Set(given)] };
  }
  if (kind === "change" && typeof path === "string" && path !== "") return { toolCallId, toolName, kind, path, ...choices };
  if (kind === "folder" && typeof path === "string" && path.startsWith("/") && typeof value["file"] === "string" && (value["access"] === "read" || value["access"] === "write")) {
    // Only "add the folder" or "no": a folder question never grants anything else.
    if (choices.choices !== undefined && choices.choices.some((choice) => choice !== "session" && choice !== "deny")) return null;
    return { toolCallId, toolName, kind, path, file: value["file"], access: value["access"], choices: ["session", "deny"] };
  }
  if (kind === "command" && typeof command === "string" && command !== "") return { toolCallId, toolName, kind, command, ...choices };
  if (kind === "internet" && typeof command === "string" && command !== "") {
    const names = stringList(value["names"]);
    const rules = stringList(value["rules"]);
    if (names === null || rules === null || typeof value["publish"] !== "boolean") return null;
    return { toolCallId, toolName, kind, command, publish: value["publish"], names, rules, ...choices };
  }
  return null;
}

function stringList(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string") ? (value as string[]) : null;
}

/**
 * Why a tool call was allowed to run, or not. Reported for every call the gate
 * sees that needed a decision, so each card can say on whose authority it ran.
 */
export type GateDecision =
  /** The user allowed this one call. */
  | "once"
  /** The user allowed this call and similar ones for the rest of the session. */
  | "session"
  /** Allowed without asking, under an earlier "session" answer. */
  | "standing"
  /** The user allowed this internet command and saved that for the project, or for all projects. */
  | "project"
  | "all"
  /** A file change allowed without asking, because "auto-approve local" is on. */
  | "auto"
  /** A command run without asking, with the internet switched off. */
  | "local"
  /** An internet command allowed without asking, under a saved answer. */
  | "saved"
  /** A read outside the thread's folders, allowed because "read anywhere" is on. */
  | "outside"
  /** The user added the folder this call needed to the thread, and the call then ran. */
  | "folder"
  | "denied"
  /** Refused by a fixed rule (outside the project, tool not enabled); the user was not asked. */
  | "blocked";

const DECISIONS: readonly GateDecision[] = ["once", "session", "standing", "project", "all", "auto", "local", "saved", "outside", "folder", "denied", "blocked"];

/** The `setStatus` key the gate reports decisions under. */
export const DECISION_STATUS_KEY = "pi-desk/decision";
const DECISION_PREFIX = "pi-desk/decision/1 ";

export interface DecisionReport {
  toolCallId: string;
  decision: GateDecision;
}

export function encodeDecision(report: DecisionReport): string {
  return DECISION_PREFIX + JSON.stringify(report);
}

export function decodeDecision(text: unknown): DecisionReport | null {
  const value = parseAfter(DECISION_PREFIX, text);
  if (!value) return null;
  const { toolCallId, decision } = value;
  if (typeof toolCallId !== "string" || toolCallId === "") return null;
  if (typeof decision !== "string" || !(DECISIONS as readonly string[]).includes(decision)) return null;
  return { toolCallId, decision: decision as GateDecision };
}

function parseAfter(prefix: string, text: unknown): Record<string, unknown> | null {
  if (typeof text !== "string" || !text.startsWith(prefix)) return null;
  try {
    const value: unknown = JSON.parse(text.slice(prefix.length));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
