/**
 * The typed contract for everything Pi writes to stdout in RPC mode.
 *
 * Compile-time: we reuse the types Pi itself exports, so an upgrade that
 * changes a shape fails `tsc` here instead of failing at runtime.
 *
 * Run-time: TypeScript types vanish when the code runs, so a line of JSON from
 * another process is `unknown` until proven otherwise. `parsePiLine` is that
 * proof: it checks the fields the rest of the app relies on and sorts each line
 * into one of five buckets. Nothing past this function ever sees raw JSON.
 *
 * Java analogy: this is the DTO validation layer at a service boundary — the
 * equivalent of Jackson deserialization plus Bean Validation, returning a
 * sealed interface (`PiRecord`) that callers must `switch` over exhaustively.
 */
import type {
  JsonAgentSessionEvent,
  RpcCommand,
  RpcExtensionUIRequest,
  RpcExtensionUIResponse,
  RpcResponse,
  RpcSessionState,
} from "@earendil-works/pi-coding-agent";

export type { RpcCommand, RpcExtensionUIRequest, RpcExtensionUIResponse, RpcResponse, RpcSessionState };

/** RPC-only event that is not part of Pi's exported session-event union. */
export interface PiExtensionErrorEvent {
  type: "extension_error";
  extensionPath: string;
  event: string;
  error: string;
}

/** Every session event Pi can emit on stdout in RPC mode. */
export type PiEvent = JsonAgentSessionEvent | PiExtensionErrorEvent;
export type PiEventType = PiEvent["type"];

/** The nested streaming update inside a `message_update` event. */
export type PiAssistantUpdate = Extract<PiEvent, { type: "message_update" }>["assistantMessageEvent"];

/** A message as it appears in events and in `get_messages`. */
export type PiMessage = Extract<PiEvent, { type: "message_end" }>["message"];

export type PiRecord =
  /** A session event with a known type and the fields we rely on. */
  | { kind: "event"; event: PiEvent }
  /** The reply to one command we sent. */
  | { kind: "response"; response: RpcResponse }
  /** An extension asking the user something (or pushing a notification). */
  | { kind: "ui_request"; request: RpcExtensionUIRequest }
  /** Valid JSON with a `type` this version of the app does not know. Not an error: Pi evolves. */
  | { kind: "unknown"; type: string; raw: Record<string, unknown> }
  /** Not JSON, not an object, or a known type with missing/wrong fields. */
  | { kind: "malformed"; reason: string; sample: string };

const SAMPLE_CHARS = 200;

type Raw = Record<string, unknown>;
/** A check returns `null` when the record is fine, or the reason it is not. */
type Check = (r: Raw) => string | null;

const isObject = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);

function need(kind: "string" | "number" | "boolean" | "object" | "array", ...fields: string[]): Check {
  return (r) => {
    for (const field of fields) {
      const v = r[field];
      const ok =
        kind === "array" ? Array.isArray(v) : kind === "object" ? isObject(v) : typeof v === kind;
      if (!ok) return `field "${field}" must be ${kind === "array" || kind === "object" ? `an ${kind}` : `a ${kind}`}`;
    }
    return null;
  };
}

function optional(kind: "string" | "object", ...fields: string[]): Check {
  return (r) => {
    for (const field of fields) {
      const v = r[field];
      if (v === undefined) continue;
      if (kind === "object" ? !isObject(v) : typeof v !== kind) return `field "${field}" must be a ${kind} when present`;
    }
    return null;
  };
}

function all(...checks: Check[]): Check {
  return (r) => {
    for (const check of checks) {
      const reason = check(r);
      if (reason) return reason;
    }
    return null;
  };
}

const none: Check = () => null;

const message: Check = (r) => {
  const m = r["message"];
  if (!isObject(m)) return 'field "message" must be an object';
  if (typeof m["role"] !== "string") return 'field "message.role" must be a string';
  return null;
};

/** Checks for the nested `assistantMessageEvent`, keyed by its own `type`. */
const UPDATE_CHECKS: Record<string, Check> = {
  start: none,
  done: none,
  error: none,
  text_start: need("number", "contentIndex"),
  thinking_start: need("number", "contentIndex"),
  text_delta: all(need("number", "contentIndex"), need("string", "delta")),
  thinking_delta: all(need("number", "contentIndex"), need("string", "delta")),
  toolcall_delta: all(need("number", "contentIndex"), need("string", "delta")),
  text_end: all(need("number", "contentIndex"), need("string", "content")),
  thinking_end: all(need("number", "contentIndex"), need("string", "content")),
  toolcall_start: all(need("number", "contentIndex"), need("string", "id", "toolName")),
  toolcall_end: all(need("number", "contentIndex"), need("object", "toolCall")),
};

const messageUpdate: Check = (r) => {
  const update = r["assistantMessageEvent"];
  if (!isObject(update)) return 'field "assistantMessageEvent" must be an object';
  const type = update["type"];
  if (typeof type !== "string") return 'field "assistantMessageEvent.type" must be a string';
  // An unknown nested type is tolerated: the reducer ignores what it does not know.
  const reason = (UPDATE_CHECKS[type] ?? none)(update);
  return reason ? `assistantMessageEvent(${type}): ${reason}` : optional("object", "usage")(r);
};

const retryScheduled = all(need("number", "attempt", "maxAttempts", "delayMs"), need("string", "errorMessage"));
const toolIdentity = need("string", "toolCallId", "toolName");

/**
 * One entry per event type documented in Pi 1.7.0's `json.md`.
 * `satisfies` makes the compiler verify the table covers the whole union:
 * if Pi adds an event type to its exported types, this stops compiling.
 */
const EVENT_CHECKS = {
  agent_start: none,
  agent_end: all(need("array", "messages"), need("boolean", "willRetry")),
  agent_settled: need("boolean", "aborted"),
  turn_start: none,
  turn_end: all(message, need("array", "toolResults")),
  message_start: message,
  message_update: messageUpdate,
  message_end: message,
  tool_execution_start: toolIdentity,
  tool_execution_update: toolIdentity,
  tool_execution_end: all(toolIdentity, need("boolean", "isError")),
  queue_update: need("array", "steering", "followUp"),
  entry_appended: need("object", "entry"),
  session_info_changed: optional("string", "name"),
  thinking_level_changed: need("string", "level"),
  compaction_start: need("string", "reason"),
  compaction_end: all(need("string", "reason"), need("boolean", "aborted", "willRetry")),
  auto_retry_start: retryScheduled,
  auto_retry_end: all(need("boolean", "success"), need("number", "attempt")),
  summarization_retry_scheduled: retryScheduled,
  summarization_retry_attempt_start: need("string", "source"),
  summarization_retry_finished: none,
  bash_execution_update: need("string", "delta"),
  extension_error: need("string", "extensionPath", "event", "error"),
} satisfies Record<PiEventType, Check>;

export const KNOWN_EVENT_TYPES = Object.keys(EVENT_CHECKS) as PiEventType[];

const responseCheck: Check = (r) =>
  all(need("string", "command"), need("boolean", "success"))(r) ??
  (r["success"] === false ? need("string", "error")(r) : null);

const uiRequestCheck = need("string", "id", "method");

function sampleOf(line: string): string {
  return line.length > SAMPLE_CHARS ? `${line.slice(0, SAMPLE_CHARS)}…` : line;
}

/** Classify one stdout line from Pi. Never throws. */
export function parsePiLine(line: string): PiRecord {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch (err) {
    return { kind: "malformed", reason: `invalid JSON: ${(err as Error).message}`, sample: sampleOf(line) };
  }
  if (!isObject(value)) {
    return { kind: "malformed", reason: "record is not a JSON object", sample: sampleOf(line) };
  }
  const type = value["type"];
  if (typeof type !== "string") {
    return { kind: "malformed", reason: 'record has no string "type"', sample: sampleOf(line) };
  }

  const malformed = (reason: string): PiRecord => ({
    kind: "malformed",
    reason: `${type}: ${reason}`,
    sample: sampleOf(line),
  });

  if (type === "response") {
    const reason = responseCheck(value);
    return reason ? malformed(reason) : { kind: "response", response: value as unknown as RpcResponse };
  }
  if (type === "extension_ui_request") {
    const reason = uiRequestCheck(value);
    return reason ? malformed(reason) : { kind: "ui_request", request: value as unknown as RpcExtensionUIRequest };
  }
  if (Object.hasOwn(EVENT_CHECKS, type)) {
    const reason = EVENT_CHECKS[type as PiEventType](value);
    return reason ? malformed(reason) : { kind: "event", event: value as unknown as PiEvent };
  }
  return { kind: "unknown", type, raw: value };
}
