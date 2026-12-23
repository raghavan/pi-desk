/**
 * The reducer: (state, action) -> new state. Pure — no I/O, no clock, no
 * randomness, never mutates its input. Given the same actions it always
 * produces the same state, which is what lets the server and the browser run
 * it independently and agree.
 *
 * Design rules
 *  - Tolerant of order and repetition. A delta for a message we never saw
 *    start creates the message; a second `message_end` updates instead of
 *    duplicating. Streams get cut and replayed in the real world.
 *  - Exhaustive. The `switch` over Pi event types has no silent default: when
 *    Pi adds an event type to its exported union, this file stops compiling
 *    until someone decides what the event means for the UI.
 *  - Only `agent_settled` means "idle". `agent_end` closes one low-level run,
 *    but Pi may still retry, compact, or process queued messages.
 */
import { CONTEXT_MESSAGE_TYPE } from "../folders.ts";
import { PIPEFAIL_DETAIL } from "../checks.ts";
import { MODEL_FALLBACK_MESSAGE } from "../model-fallback.ts";
import { parseImageRef } from "../images.ts";
import type { ImageRef } from "../images.ts";
import type { PiAssistantUpdate, PiEvent, PiMessage } from "../pi-records.ts";
import type {
  AppAction,
  AppState,
  AssistantItem,
  AssistantStatus,
  Block,
  NoticeItem,
  TimelineItem,
  ToolRun,
  ToolTruncation,
  UserItem,
} from "./app-state.ts";
import { isRecord } from "../is-record.ts";

export function appReducer(state: AppState, action: AppAction): AppState {
  switch (action.type) {
    case "agent_status": {
      const next: AppState = {
        ...state,
        agent: action.status,
        session: action.session === undefined ? state.session : action.session,
      };
      // Any status other than "ready" means no process is streaming to us.
      return action.status.phase === "ready"
        ? next
        : { ...interruptTools(interruptStreaming(next)), permissions: NO_PERMISSIONS, run: { phase: "idle", lastAborted: false } };
    }
    case "history_loaded":
      return loadHistory(state, action.messages, action.isStreaming);
    case "folders_changed":
      return { ...state, folders: action.folders };
    case "permission_setup":
      return { ...state, permissionSetup: action.setup };
    case "queue_changed":
      return { ...state, queue: action.queue, queuePaused: action.paused };
    case "pi_event":
      return reducePiEvent(state, action.event);
    case "session_usage":
      return { ...state, usage: action.usage };
    case "pi_unknown":
      return { ...state, diagnostics: { ...state.diagnostics, unknown: state.diagnostics.unknown + 1 } };
    case "pi_malformed":
      return {
        ...state,
        diagnostics: {
          ...state.diagnostics,
          malformed: state.diagnostics.malformed + 1,
          last: { reason: action.reason, sample: action.sample },
        },
      };
    case "notice":
      return pushNotice(state, action.level, action.text);
    case "permission_requested":
      // Pi re-sends nothing, but a snapshot plus a replayed action could: keep one per id.
      return state.permissions.some((p) => p.requestId === action.request.requestId)
        ? state
        : { ...state, permissions: [...state.permissions, action.request] };
    case "permission_closed":
      return state.permissions.some((p) => p.requestId === action.requestId)
        ? { ...state, permissions: state.permissions.filter((p) => p.requestId !== action.requestId) }
        : state;
    case "tool_permission":
      // Unlike a late "start", this may arrive for a finished run (a blocked call ends at once).
      return upsertTool(state, action.toolCallId, true, (prev) => ({ ...(prev ?? emptyTool(action.toolCallId, "")), permission: action.decision }));
    default:
      return assertNever(action);
  }
}

// ---- Pi events ------------------------------------------------------------

function reducePiEvent(state: AppState, event: PiEvent): AppState {
  switch (event.type) {
    // Run lifecycle
    case "agent_start":
      return { ...state, run: { phase: "running" } };
    case "agent_settled":
      // The only event that means "Pi is done". If a message is somehow still
      // open, close it rather than leave a spinner forever.
      return {
        ...interruptTools(interruptStreaming(state, event.aborted ? "aborted" : "interrupted")),
        // Nothing can be waiting for an answer once Pi is idle.
        permissions: NO_PERMISSIONS,
        run: { phase: "idle", lastAborted: event.aborted },
      };
    case "auto_retry_start":
      return {
        ...state,
        run: {
          phase: "retrying",
          attempt: event.attempt,
          maxAttempts: event.maxAttempts,
          delayMs: event.delayMs,
          errorMessage: event.errorMessage,
        },
      };
    case "auto_retry_end":
      return event.success
        ? { ...state, run: { phase: "running" } }
        : pushNotice({ ...state, run: { phase: "running" } }, "error", `Gave up after ${event.attempt} attempts: ${event.finalError ?? "unknown error"}`);
    case "compaction_start":
      return {
        ...state,
        run: { phase: "compacting", reason: event.reason, resumeTo: state.run.phase === "idle" ? "idle" : "running" },
      };
    case "compaction_end": {
      const resumeTo = event.willRetry ? "running" : state.run.phase === "compacting" ? state.run.resumeTo : "running";
      const next: AppState = { ...state, run: resumeTo === "idle" ? { phase: "idle", lastAborted: false } : { phase: "running" } };
      return event.errorMessage ? pushNotice(next, "error", `Compaction failed: ${event.errorMessage}`) : next;
    }

    // Messages
    case "message_start":
      return onMessageStart(state, event.message);
    case "message_update":
      return onMessageUpdate(state, event.assistantMessageEvent);
    case "message_end":
      return onMessageEnd(state, event.message);

    // Tools. Events can repeat or arrive late; a finished tool never goes back
    // to "running" (see `upsertTool`).
    case "tool_execution_start":
      // A repeated start keeps the output already received.
      return upsertTool(state, event.toolCallId, false, (prev) => ({
        ...(prev ?? emptyTool(event.toolCallId, event.toolName)),
        ...(event.args === undefined ? {} : { args: event.args }),
      }));
    case "tool_execution_update":
      // `partialResult` is a snapshot of the output so far, not an increment
      // (Pi's bash tool re-sends the whole tail), so it replaces the output.
      return upsertTool(state, event.toolCallId, false, (prev) => ({
        ...toolCore(prev, event.toolCallId, event.toolName, event.args),
        ...resultFields(event.partialResult),
      }));
    case "tool_execution_end":
      return upsertTool(state, event.toolCallId, true, (prev) => ({
        ...toolCore(prev, event.toolCallId, event.toolName, undefined),
        ...resultFields(event.result),
        status: event.isError ? "error" : "done",
        ...(typeof event.durationMs === "number" ? { durationMs: event.durationMs } : {}),
      }));

    // Session metadata
    case "session_info_changed":
      return state.session ? { ...state, session: withName(state.session, event.name) } : state;
    case "thinking_level_changed":
      return state.session ? { ...state, session: { ...state.session, thinkingLevel: event.level } } : state;

    case "extension_error":
      return pushNotice(state, "error", `Extension error in ${event.extensionPath} (${event.event}): ${event.error}`);

    // Deliberately no effect on the UI yet. Listed one by one, so each is a
    // recorded decision rather than an accident:
    case "entry_appended": {
      const entry = event.entry;
      if (entry.type !== "custom_message" || entry.customType !== MODEL_FALLBACK_MESSAGE) return state;
      return onMessageEnd(state, { role: "custom", customType: entry.customType, content: entry.content, display: entry.display, timestamp: Date.parse(entry.timestamp) });
    }
    case "agent_end": // not "done" — see agent_settled
    case "turn_start":
    case "turn_end": // message_end already delivered the content
    case "queue_update": // Pi's own queue, which we do not use: ours is `AppState.queue`, kept by the host
    case "summarization_retry_scheduled":
    case "summarization_retry_attempt_start":
    case "summarization_retry_finished":
    case "bash_execution_update": // only for the RPC `bash` command, which we do not send
      return state;

    default:
      return assertNever(event);
  }
}

function onMessageStart(state: AppState, message: PiMessage): AppState {
  if (message.role === "user") {
    return pushItem(state, (id) => userItem(id, message));
  }
  if (message.role === "assistant") {
    // A new assistant message while another is still open means we missed its
    // end. Close the old one so only one item ever shows as streaming.
    const closed = interruptStreaming(state);
    const id = `m${closed.nextId}`;
    const item: AssistantItem = {
      kind: "assistant",
      id,
      ...timestampOf(message),
      blocks: blocksFromContent(message.content),
      status: "streaming",
    };
    return { ...closed, timeline: [...closed.timeline, item], streamingId: id, nextId: closed.nextId + 1 };
  }
  return state; // tool results are handled when they end; other roles have no UI
}

function onMessageUpdate(state: AppState, update: PiAssistantUpdate): AppState {
  // Deltas for a message whose start we never saw (e.g. a browser that joined
  // late): create the message so the text still appears.
  const ready = state.streamingId === null ? openAssistant(state) : state;
  return updateStreaming(ready, (item) => ({ ...item, blocks: applyUpdate(item.blocks, update) }));
}

function onMessageEnd(state: AppState, message: PiMessage): AppState {
  if (message.role === "user") {
    const final = userItem("", message);
    const index = findLastIndex(state.timeline, (it) => it.kind === "user" && it.ts !== undefined && it.ts === final.ts);
    if (index === -1) return pushItem(state, (id) => ({ ...final, id }));
    // Keep a note already attached (it arrives after the prompt, so normally there is none yet).
    return replaceAt(state, index, (it) => ({ ...final, id: it.id, ...(it.kind === "user" && it.note !== undefined ? { note: it.note } : {}) }));
  }
  if (message.role === "custom") {
    const timeline = withContextNote(state.timeline, message);
    return timeline === state.timeline ? state : { ...state, timeline };
  }
  if (message.role === "toolResult") {
    // Says the same as `tool_execution_end`. Applying both keeps the card right
    // even if one of them was missed.
    const run = toolRunFromMessage(message);
    if (!run) return state;
    return upsertTool(state, run.toolCallId, true, (prev) => ({ ...toolCore(prev, run.toolCallId, run.name, undefined), ...run }));
  }
  if (message.role !== "assistant") return state;

  const finalize = (item: AssistantItem): AssistantItem => finalAssistant(item.id, message);

  if (state.streamingId !== null) {
    return { ...updateStreaming(state, finalize), streamingId: null };
  }
  // No open message: either a repeated `message_end` (same timestamp → update
  // in place) or one whose start and deltas we never saw (→ append).
  const ts = timestampOf(message).ts;
  const index = findLastIndex(state.timeline, (it) => it.kind === "assistant" && it.ts !== undefined && it.ts === ts);
  if (index !== -1) return replaceAt(state, index, (it) => finalize(it as AssistantItem));
  return pushItem(state, (id) => finalAssistant(id, message));
}

/** Apply one streaming update to a message's blocks. `contentIndex` addresses the block. */
function applyUpdate(blocks: Block[], update: PiAssistantUpdate): Block[] {
  switch (update.type) {
    case "text_start":
      return setBlock(blocks, update.contentIndex, (b) => (b?.type === "text" ? b : { type: "text", text: "" }));
    case "text_delta":
      return setBlock(blocks, update.contentIndex, (b) => ({ type: "text", text: (b?.type === "text" ? b.text : "") + update.delta }));
    case "text_end":
      // `*_end` carries the authoritative content: replace what we reconstructed.
      return setBlock(blocks, update.contentIndex, () => ({ type: "text", text: update.content }));
    case "thinking_start":
      return setBlock(blocks, update.contentIndex, (b) => (b?.type === "thinking" ? b : { type: "thinking", text: "" }));
    case "thinking_delta":
      return setBlock(blocks, update.contentIndex, (b) => ({
        type: "thinking",
        text: (b?.type === "thinking" ? b.text : "") + update.delta,
      }));
    case "thinking_end":
      return setBlock(blocks, update.contentIndex, () => ({ type: "thinking", text: update.content }));
    case "toolcall_start":
      return setBlock(blocks, update.contentIndex, () => ({
        type: "toolCall",
        toolCallId: update.id,
        name: update.toolName,
        argsText: "",
      }));
    case "toolcall_delta":
      return setBlock(blocks, update.contentIndex, (b) =>
        b?.type === "toolCall"
          ? { ...b, argsText: b.argsText + update.delta }
          : { type: "toolCall", toolCallId: "", name: "", argsText: update.delta },
      );
    case "toolcall_end":
      return setBlock(blocks, update.contentIndex, () => toolCallBlock(update.toolCall));
    case "start":
    case "done":
    case "error":
      // Pi turns these into message_start / message_end; nothing to do here.
      return blocks;
    default:
      // The validator lets unknown nested types through on purpose (Pi evolves).
      // Unlike top-level events, ignoring one costs at most a missing block.
      return blocks;
  }
}

// ---- history --------------------------------------------------------------

function loadHistory(state: AppState, messages: PiMessage[], isStreaming: boolean): AppState {
  let nextId = state.nextId;
  let timeline: TimelineItem[] = [];
  const runs: ToolRun[] = [];
  for (const message of messages) {
    if (message.role === "user") timeline.push(userItem(`m${nextId++}`, message));
    else if (message.role === "assistant") timeline.push(finalAssistant(`m${nextId++}`, message));
    else if (message.role === "custom") timeline = withContextNote(timeline, message);
    else if (message.role === "toolResult") {
      const run = toolRunFromMessage(message);
      if (run) runs.push(run);
    }
  }
  return {
    ...state,
    timeline,
    tools: mapOfTools(runs),
    permissions: NO_PERMISSIONS,
    usage: null, // another session's figures must not linger; the host asks Pi again
    nextId,
    streamingId: null,
    run: isStreaming ? { phase: "running" } : { phase: "idle", lastAborted: false },
  };
}

// ---- converting Pi messages -----------------------------------------------
// Message *content* is not covered by the boundary validator (it only checks
// `role`), so these converters look before they leap.

/**
 * Pi Desk's context message (the note about added folders and memory, see `prompt-context.ts`) follows the
 * prompt it was given with. It is drawn on that prompt, as labels, and not as a message of its own.
 * Fallback messages render as muted, persisted notices. Other custom messages are ignored.
 */
function withContextNote(timeline: TimelineItem[], message: PiMessage): TimelineItem[] {
  const m = message as { customType?: unknown; content?: unknown; timestamp?: unknown };
  if (m.customType === MODEL_FALLBACK_MESSAGE && typeof m.content === "string" && typeof m.timestamp === "number") {
    const id = `fallback-${m.timestamp}`;
    if (timeline.some((item) => item.id === id)) return timeline;
    return [...timeline, { kind: "notice", id, level: "info", text: m.content }];
  }
  if (m.customType !== CONTEXT_MESSAGE_TYPE) return timeline;
  const note = typeof m.content === "string" ? m.content : textOfUserContent(m.content);
  if (note === "") return timeline;
  const index = findLastIndex(timeline, (it) => it.kind === "user");
  if (index === -1) return timeline;
  const prompt = timeline[index] as UserItem;
  if (prompt.note === note) return timeline;
  return [...timeline.slice(0, index), { ...prompt, note }, ...timeline.slice(index + 1)];
}

function userItem(id: string, message: PiMessage): UserItem {
  const content = (message as { content?: unknown }).content;
  const images = Array.isArray(content) ? content.map(parseImageRef).filter((ref): ref is ImageRef => ref !== null) : [];
  return { kind: "user", id, ...timestampOf(message), text: textOfUserContent(content), ...(images.length > 0 ? { images } : {}) };
}

function finalAssistant(id: string, message: PiMessage): AssistantItem {
  const m = message as { content?: unknown; stopReason?: unknown; errorMessage?: unknown };
  const status: AssistantStatus = m.stopReason === "aborted" ? "aborted" : m.stopReason === "error" ? "error" : "complete";
  return {
    kind: "assistant",
    id,
    ...timestampOf(message),
    blocks: blocksFromContent(m.content),
    status,
    ...(typeof m.errorMessage === "string" ? { errorMessage: m.errorMessage } : {}),
  };
}

function timestampOf(message: PiMessage): { ts?: number } {
  const ts = (message as { timestamp?: unknown }).timestamp;
  return typeof ts === "number" ? { ts } : {};
}

function textOfUserContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part: unknown) => {
      if (!isRecord(part)) return "";
      if (part["type"] === "text" && typeof part["text"] === "string") return part["text"];
      // An image the server kept is drawn as a picture (`UserItem.images`); one it could not keep is named in the text.
      if (part["type"] === "image") return parseImageRef(part) ? "" : "[image]";
      return "";
    })
    .join("");
}

function blocksFromContent(content: unknown): Block[] {
  if (!Array.isArray(content)) return [];
  const blocks: Block[] = [];
  for (const part of content as unknown[]) {
    if (!isRecord(part)) continue;
    if (part["type"] === "text" && typeof part["text"] === "string") {
      blocks.push({ type: "text", text: part["text"] });
    } else if (part["type"] === "thinking" && typeof part["thinking"] === "string") {
      blocks.push({ type: "thinking", text: part["thinking"] });
    } else if (part["type"] === "toolCall") {
      blocks.push(toolCallBlock(part));
    }
  }
  return blocks;
}

function toolCallBlock(toolCall: unknown): Block {
  const call = isRecord(toolCall) ? toolCall : {};
  const args = call["arguments"];
  return {
    type: "toolCall",
    toolCallId: typeof call["id"] === "string" ? call["id"] : "",
    name: typeof call["name"] === "string" ? call["name"] : "",
    argsText: args === undefined ? "" : JSON.stringify(args),
    ...(args === undefined ? {} : { args }),
  };
}

// ---- tools ----------------------------------------------------------------

const NO_PERMISSIONS: AppState["permissions"] = [];

/** Pi caps built-in tool output at about 50 KB; this bounds what other tools can make us hold. */
export const MAX_TOOL_OUTPUT_CHARS = 200_000;

function emptyTool(toolCallId: string, name: string): ToolRun {
  return { toolCallId, name, status: "running", output: "", clippedChars: 0, images: 0 };
}

/**
 * The part of a run that survives a new result: who it is, what it was called
 * with, and on whose authority. Everything about the *result* is taken from the newest result
 * only, so nothing stale (a truncation note, an old patch) is carried over.
 */
function toolCore(prev: ToolRun | undefined, toolCallId: string, name: string, args: unknown): ToolRun {
  const known = args !== undefined ? args : prev?.args;
  return {
    ...emptyTool(toolCallId, name || prev?.name || ""),
    ...(known === undefined ? {} : { args: known }),
    ...(prev?.permission === undefined ? {} : { permission: prev.permission }),
  };
}

/**
 * Create or change one tool run. A run that already has its final result is
 * only changed by another final result: a late or replayed `start` or `update`
 * must not turn a finished card back into a spinner.
 */
function upsertTool(state: AppState, toolCallId: string, isFinal: boolean, change: (prev: ToolRun | undefined) => ToolRun): AppState {
  const prev = Object.hasOwn(state.tools, toolCallId) ? state.tools[toolCallId] : undefined;
  if (prev && prev.status !== "running" && !isFinal) return state;
  return { ...state, tools: { ...state.tools, [toolCallId]: change(prev) } };
}

/** Tools still marked as running when nothing can be running any more. */
function interruptTools(state: AppState): AppState {
  if (!Object.values(state.tools).some((run) => run.status === "running")) return state;
  return { ...state, tools: mapOfTools(Object.values(state.tools).map((run) => (run.status === "running" ? { ...run, status: "interrupted" } : run))) };
}

/**
 * Build the id → run map. Ids come from the model, so one could be
 * "__proto__": assigning that with `map[id] = run` would set the object's
 * prototype instead of adding an entry. `Object.fromEntries` (like the
 * computed key in `upsertTool`) always defines an ordinary property.
 */
function mapOfTools(runs: readonly ToolRun[]): Record<string, ToolRun> {
  return Object.fromEntries(runs.map((run) => [run.toolCallId, run]));
}

type ResultFields = Pick<ToolRun, "output" | "clippedChars" | "images" | "truncation" | "patch" | "exitCode" | "pipefail">;

/**
 * Read a tool result (final or partial). Its shape belongs to the tool, not to
 * Pi's event contract, so every field is checked before use. Absent facts are
 * absent keys, never `undefined` values: the state must survive a trip through
 * JSON unchanged, because that is how it reaches the browser.
 */
function resultFields(result: unknown): ResultFields {
  const r = isRecord(result) ? result : {};
  const parts = Array.isArray(r["content"]) ? (r["content"] as unknown[]) : [];
  let text = "";
  let images = 0;
  for (const part of parts) {
    if (!isRecord(part)) continue;
    if (part["type"] === "text" && typeof part["text"] === "string") text += part["text"];
    else if (part["type"] === "image") images++;
  }
  const details = isRecord(r["details"]) ? r["details"] : {};
  const structured = isRecord(r["structuredContent"]) ? r["structuredContent"] : {};
  const clippedChars = Math.max(0, text.length - MAX_TOOL_OUTPUT_CHARS);
  const truncation = truncationOf(details);
  const patch = details["patch"];
  const exitCode = structured["exit_code"];
  return {
    output: clippedChars > 0 ? text.slice(0, MAX_TOOL_OUTPUT_CHARS) : text,
    clippedChars,
    images,
    ...(truncation ? { truncation } : {}),
    ...(typeof patch === "string" && patch !== "" ? { patch } : {}),
    ...(typeof exitCode === "number" ? { exitCode } : {}),
    ...(details[PIPEFAIL_DETAIL] === true ? { pipefail: true as const } : {}),
  };
}

function truncationOf(details: Record<string, unknown>): ToolTruncation | undefined {
  const t = details["truncation"];
  if (!isRecord(t) || t["truncated"] !== true) return undefined;
  if (typeof t["totalLines"] !== "number" || typeof t["outputLines"] !== "number") return undefined;
  return {
    totalLines: t["totalLines"],
    outputLines: t["outputLines"],
    ...(typeof details["fullOutputPath"] === "string" ? { fullOutputPath: details["fullOutputPath"] } : {}),
  };
}

/** A stored `toolResult` message carries the same information as `tool_execution_end`. */
function toolRunFromMessage(message: PiMessage): ToolRun | undefined {
  const m = message as { toolCallId?: unknown; toolName?: unknown; isError?: unknown; durationMs?: unknown };
  if (typeof m.toolCallId !== "string" || m.toolCallId === "") return undefined;
  return {
    ...emptyTool(m.toolCallId, typeof m.toolName === "string" ? m.toolName : ""),
    ...resultFields(message),
    status: m.isError === true ? "error" : "done",
    ...(typeof m.durationMs === "number" ? { durationMs: m.durationMs } : {}),
  };
}

// ---- small immutable helpers ------------------------------------------------

function pushItem(state: AppState, make: (id: string) => TimelineItem): AppState {
  return { ...state, timeline: [...state.timeline, make(`m${state.nextId}`)], nextId: state.nextId + 1 };
}

function pushNotice(state: AppState, level: NoticeItem["level"], text: string): AppState {
  return pushItem(state, (id) => ({ kind: "notice", id, level, text }));
}

function replaceAt(state: AppState, index: number, change: (item: TimelineItem) => TimelineItem): AppState {
  const timeline = state.timeline.slice();
  const current = timeline[index];
  if (current === undefined) return state;
  timeline[index] = change(current);
  return { ...state, timeline };
}

function openAssistant(state: AppState): AppState {
  const id = `m${state.nextId}`;
  const item: AssistantItem = { kind: "assistant", id, blocks: [], status: "streaming" };
  return { ...state, timeline: [...state.timeline, item], streamingId: id, nextId: state.nextId + 1 };
}

function updateStreaming(state: AppState, change: (item: AssistantItem) => AssistantItem): AppState {
  const index = findLastIndex(state.timeline, (it) => it.id === state.streamingId);
  if (index === -1) return { ...state, streamingId: null };
  return replaceAt(state, index, (it) => (it.kind === "assistant" ? change(it) : it));
}

/** Close the open assistant message, if any, without an authoritative ending. */
function interruptStreaming(state: AppState, status: AssistantStatus = "interrupted"): AppState {
  if (state.streamingId === null) return state;
  return { ...updateStreaming(state, (item) => ({ ...item, status })), streamingId: null };
}

/** Return a copy of `blocks` with the block at `index` replaced; fills any gap with empty text. */
function setBlock(blocks: Block[], index: number, change: (current: Block | undefined) => Block): Block[] {
  if (!Number.isInteger(index) || index < 0 || index > MAX_BLOCKS) return blocks;
  const next = blocks.slice();
  while (next.length < index) next.push({ type: "text", text: "" });
  next[index] = change(blocks[index]);
  return next;
}

/** Guards against a corrupt `contentIndex` allocating a huge array. */
const MAX_BLOCKS = 10_000;

function withName<T extends { sessionName?: string }>(session: T, name: string | undefined): T {
  const { sessionName: _dropped, ...rest } = session;
  return (name === undefined ? rest : { ...rest, sessionName: name }) as T;
}

function findLastIndex<T>(items: readonly T[], test: (item: T) => boolean): number {
  for (let i = items.length - 1; i >= 0; i--) {
    if (test(items[i] as T)) return i;
  }
  return -1;
}

/**
 * Compile-time exhaustiveness check. If a `switch` misses a case, the value
 * reaching here is not `never` and the build fails. It cannot be reached at
 * run time through `parsePiLine`, which only admits known event types; if it
 * ever is, it throws and the caller keeps its previous state (see
 * `AgentHost.dispatch` and the browser's `uiReducer`).
 */
function assertNever(value: never): never;
function assertNever(value: unknown): never {
  throw new UnhandledCaseError(value);
}

export class UnhandledCaseError extends Error {
  override readonly name = "UnhandledCaseError";
  constructor(value: unknown) {
    super(`Unhandled case: ${JSON.stringify(value)?.slice(0, 200)}`);
  }
}
