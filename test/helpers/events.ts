/** Builders for Pi events, so tests read as scenarios rather than JSON blobs. */
import { readFileSync } from "node:fs";
import { parsePiLine } from "../../src/shared/pi-records.ts";
import type { PiEvent, PiMessage, PiRecord } from "../../src/shared/pi-records.ts";
import { appReducer } from "../../src/shared/state/app-reducer.ts";
import { initialAppState } from "../../src/shared/state/app-state.ts";
import type { AppAction, AppState } from "../../src/shared/state/app-state.ts";

/** Build a typed event from loosely-typed test data by passing it through the real validator. */
export function ev(value: Record<string, unknown>): PiEvent {
  const record = parsePiLine(JSON.stringify(value));
  if (record.kind !== "event") throw new Error(`not a valid event: ${JSON.stringify(record)}`);
  return record.event;
}

export const userMessage = (text: string, timestamp = 1000) => ({ role: "user", content: text, timestamp });

export const assistantMessage = (text: string, extra: Record<string, unknown> = {}) => ({
  role: "assistant",
  content: text === "" ? [] : [{ type: "text", text }],
  stopReason: "stop",
  timestamp: 2000,
  ...extra,
});

export const update = (inner: Record<string, unknown>) => ev({ type: "message_update", usage: {}, assistantMessageEvent: inner });
export const textDelta = (delta: string, contentIndex = 0) => update({ type: "text_delta", contentIndex, delta });

// ---- tools ----------------------------------------------------------------

export const textResult = (text: string, extra: Record<string, unknown> = {}) => ({ content: [{ type: "text", text }], ...extra });

export const toolStart = (toolCallId: string, toolName: string, args: unknown = {}) =>
  ev({ type: "tool_execution_start", toolCallId, toolName, args });

export const toolUpdate = (toolCallId: string, toolName: string, partialResult: unknown, args?: unknown) =>
  ev({ type: "tool_execution_update", toolCallId, toolName, ...(args === undefined ? {} : { args }), partialResult });

export const toolEnd = (toolCallId: string, toolName: string, result: unknown, extra: Record<string, unknown> = {}) =>
  ev({ type: "tool_execution_end", toolCallId, toolName, result, isError: false, ...extra });

export const toolResultMessage = (toolCallId: string, toolName: string, text: string, extra: Record<string, unknown> = {}) => ({
  role: "toolResult",
  toolCallId,
  toolName,
  content: [{ type: "text", text }],
  isError: false,
  timestamp: 3000,
  ...extra,
});

/** An assistant message that calls one tool. */
export const toolCallMessage = (toolCallId: string, name: string, args: unknown, extra: Record<string, unknown> = {}) => ({
  role: "assistant",
  content: [{ type: "toolCall", id: toolCallId, name, arguments: args }],
  stopReason: "toolUse",
  timestamp: 2500,
  ...extra,
});

export const asMessages = (messages: unknown[]) => messages as PiMessage[];

export function ready(): AppState {
  return appReducer(initialAppState({ cwd: "/project" }), { type: "agent_status", status: { phase: "ready" } });
}

export function run(state: AppState, ...events: PiEvent[]): AppState {
  return events.reduce((s, event) => appReducer(s, { type: "pi_event", event }), state);
}

export function apply(state: AppState, ...actions: AppAction[]): AppState {
  return actions.reduce(appReducer, state);
}

/** Read a recorded Pi stdout stream: a name under `test/fixtures`, or a path from the repo root. */
export function loadFixture(name: string): PiRecord[] {
  const location = name.includes("/") ? `../../${name}` : `../fixtures/${name}`;
  const text = readFileSync(new URL(location, import.meta.url), "utf8");
  return text.split("\n").filter((l) => l !== "").map(parsePiLine);
}

/** Recursively freeze, so any mutation by the reducer throws. */
export function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}
