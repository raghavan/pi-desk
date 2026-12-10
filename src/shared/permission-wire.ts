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
 *  - `once`: this one call. There is no answer that lasts: a question is about the call it shows.
 *  - `folder`, `folder-read`: add the folder the question names to the conversation, for reading and changing,
 *    or for reading only. The server adds it before the gate hears the answer; the gate then checks the call again.
 *  - `each`: offered only by a question about several commands (`PermissionAsk.also`): ask about them one at a time instead.
 * On a question about several commands, every other answer is for all of them.
 */
export const PERMISSION_CHOICES = ["once", "folder", "folder-read", "each", "deny"] as const;
export type PermissionChoice = (typeof PERMISSION_CHOICES)[number];

/** The answers offered when a question does not say which it offers. */
export const DEFAULT_CHOICES: readonly PermissionChoice[] = ["once", "deny"];

export function isPermissionChoice(value: unknown): value is PermissionChoice {
  return typeof value === "string" && (PERMISSION_CHOICES as readonly string[]).includes(value);
}

/**
 * When Pi asks before it runs a command.
 *  - `ask`: every command is put to the user.
 *  - `auto`: a decision model is asked whether the command fits what the user asked for (`judge.ts`); a
 *    confident yes runs it, anything else is put to the user.
 *  - `all`: no command is put to the user.
 * Reading and changing files in the thread's folders is never asked about, in any mode.
 */
export const PERMISSION_MODES = ["ask", "auto", "all"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === "string" && (PERMISSION_MODES as readonly string[]).includes(value);
}

/**
 * `change`: write or edit a file in the project. `command`: run a shell command.
 * `logins`: run a shell command with the user's logins, while "read-only internet" is on (the command asked for them).
 * `folder`: a file tool wants a path outside the conversation's folders; allowing adds a folder to the conversation.
 */
export type PermissionKind = "change" | "command" | "logins" | "folder";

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
  /** The whole shell command (kinds "command" and "logins"). */
  command?: string;
  /** The answers offered, in order. Absent: `DEFAULT_CHOICES`. */
  choices?: PermissionChoice[];
  /** Kind "command", in "auto" mode: the decision model was asked and did not say the command fits. */
  unsure?: boolean;
  /**
   * Kind "command": the commands of the step's other calls that would be asked about in the same way, in order.
   * The answer is for `command` and all of these. Each runs only if it is, character for character, what is
   * listed here. Absent or empty: the question is about `command` alone.
   */
  also?: string[];
  /** Kind "folder": the folder a `folder` or `folder-read` answer adds to the conversation. `path` is inside it. */
  folder?: string;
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
  // The other commands a question covers. "Decide one by one" only makes sense where there are several.
  const others = value["also"] === undefined ? [] : stringList(value["also"]);
  if (others === null || others.some((entry) => entry === "") || (others.length === 0 && choices.choices?.includes("each"))) return null;
  const also = others.length === 0 ? {} : { also: others };
  if (kind === "command" && typeof command === "string" && command !== "") return { toolCallId, toolName, kind, command, ...(value["unsure"] === true ? { unsure: true } : {}), ...also, ...choices };
  // With the user's logins: always about the one command, and only yes or no.
  if (kind === "logins" && typeof command === "string" && command !== "" && others.length === 0) return { toolCallId, toolName, kind, command, choices: ["once", "deny"] };
  if (kind === "folder" && typeof path === "string" && path !== "" && typeof value["folder"] === "string" && value["folder"] !== "") {
    // Only the folder answers and "deny": a folder question has no "once".
    if (choices.choices !== undefined && !choices.choices.every((choice) => choice === "folder" || choice === "folder-read" || choice === "deny")) return null;
    return { toolCallId, toolName, kind, path, folder: value["folder"], choices: choices.choices ?? ["folder", "deny"] };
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
  /** The user allowed this one command to run with their logins, while "read-only internet" is on. */
  | "logins"
  /** A command run without asking in "auto" mode: the decision model said it fits what the user asked for. */
  | "auto"
  /** A command run without asking, because the mode is "approve all". */
  | "approved"
  /** A read outside the thread's folders, allowed because "read anywhere" is on. */
  | "outside"
  /** The user added the folder this call reaches into to the conversation, for reading and changing or for reading only. */
  | "folder"
  | "folder-read"
  | "denied"
  /** Refused by a fixed rule (outside the project, tool not enabled); the user was not asked. */
  | "blocked";

const DECISIONS: readonly GateDecision[] = ["once", "logins", "auto", "approved", "outside", "folder", "folder-read", "denied", "blocked"];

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

/**
 * The gate says, when a session starts, which decision model "auto" mode would ask, or that there is none
 * (`setStatus(JUDGE_STATUS_KEY, ...)`). Without one the mode cannot be chosen, and the gate asks about every command.
 */
export const JUDGE_STATUS_KEY = "pi-desk/judge";
const JUDGE_PREFIX = "pi-desk/judge/1 ";

/** `model`: "provider/id" of the decision model, or null when none is available. */
export function encodeJudge(model: string | null): string {
  return JUDGE_PREFIX + JSON.stringify({ model });
}

/** The decision model's name, null for "none", or undefined for anything that is not the gate's report. */
export function decodeJudge(text: unknown): string | null | undefined {
  const value = parseAfter(JUDGE_PREFIX, text);
  if (!value) return undefined;
  const model = value["model"];
  return model === null ? null : typeof model === "string" && model !== "" && model.length <= 200 ? model : undefined;
}
