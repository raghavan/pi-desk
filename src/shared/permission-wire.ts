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

/** What the user can answer. These exact strings are the `select` options. */
export const PERMISSION_CHOICES = ["once", "session", "deny"] as const;
export type PermissionChoice = (typeof PERMISSION_CHOICES)[number];

export function isPermissionChoice(value: unknown): value is PermissionChoice {
  return typeof value === "string" && (PERMISSION_CHOICES as readonly string[]).includes(value);
}

/** `change`: write or edit a file in the project. `command`: run a shell command. */
export type PermissionKind = "change" | "command";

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
  /** The whole shell command (kind "command"). */
  command?: string;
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
  if (kind === "change" && typeof path === "string" && path !== "") return { toolCallId, toolName, kind, path };
  if (kind === "command" && typeof command === "string" && command !== "") return { toolCallId, toolName, kind, command };
  return null;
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
  | "denied"
  /** Refused by a fixed rule (outside the project, tool not enabled); the user was not asked. */
  | "blocked";

const DECISIONS: readonly GateDecision[] = ["once", "session", "standing", "denied", "blocked"];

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
