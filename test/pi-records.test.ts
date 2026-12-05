import { describe, expect, it } from "vitest";
import { KNOWN_EVENT_TYPES, parsePiLine } from "../src/shared/pi-records.ts";

const line = (value: unknown) => JSON.stringify(value);

describe("parsePiLine", () => {
  it("accepts a well-formed event", () => {
    const record = parsePiLine(line({ type: "agent_settled", aborted: false }));
    expect(record).toEqual({ kind: "event", event: { type: "agent_settled", aborted: false } });
  });

  it("accepts a streaming text delta", () => {
    const record = parsePiLine(
      line({ type: "message_update", usage: {}, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hi" } }),
    );
    expect(record.kind).toBe("event");
  });

  it("classifies responses and extension UI requests separately from events", () => {
    expect(parsePiLine(line({ id: "r1", type: "response", command: "prompt", success: true })).kind).toBe("response");
    expect(parsePiLine(line({ type: "extension_ui_request", id: "u1", method: "confirm", title: "?" })).kind).toBe("ui_request");
  });

  it("treats an unknown type as 'unknown', not as an error (Pi adds events over time)", () => {
    const record = parsePiLine(line({ type: "some_future_event", x: 1 }));
    expect(record).toEqual({ kind: "unknown", type: "some_future_event", raw: { type: "some_future_event", x: 1 } });
  });

  it.each([
    ["invalid JSON", "{not json"],
    ["a JSON array", "[1,2]"],
    ["a JSON string", '"hello"'],
    ["null", "null"],
    ["an object without type", line({ foo: 1 })],
    ["a non-string type", line({ type: 7 })],
  ])("rejects %s as malformed", (_name, raw) => {
    expect(parsePiLine(raw).kind).toBe("malformed");
  });

  it.each([
    ["agent_settled without aborted", { type: "agent_settled" }],
    ["agent_end with wrong field types", { type: "agent_end", messages: "nope", willRetry: false }],
    ["message_start without a message", { type: "message_start" }],
    ["message_end whose message has no role", { type: "message_end", message: {} }],
    ["message_update without the nested event", { type: "message_update" }],
    ["text_delta without delta", { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0 } }],
    ["text_delta with a string index", { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: "0", delta: "x" } }],
    ["tool_execution_end without isError", { type: "tool_execution_end", toolCallId: "c", toolName: "bash" }],
    ["a failed response without an error", { type: "response", command: "prompt", success: false }],
    ["an extension UI request without id", { type: "extension_ui_request", method: "confirm" }],
  ])("rejects %s as malformed", (_name, value) => {
    const record = parsePiLine(line(value));
    expect(record.kind).toBe("malformed");
  });

  it("tolerates an unknown nested update type inside message_update", () => {
    const record = parsePiLine(line({ type: "message_update", assistantMessageEvent: { type: "future_delta" } }));
    expect(record.kind).toBe("event");
  });

  it("truncates the sample it keeps of a malformed line", () => {
    const record = parsePiLine("x".repeat(5000));
    expect(record.kind === "malformed" && record.sample.length).toBeLessThan(250);
  });

  it("knows every event type documented for Pi 1.7.0", () => {
    expect([...KNOWN_EVENT_TYPES].sort()).toEqual(
      [
        "agent_start", "agent_end", "agent_settled", "turn_start", "turn_end",
        "message_start", "message_update", "message_end",
        "tool_execution_start", "tool_execution_update", "tool_execution_end",
        "queue_update", "entry_appended", "session_info_changed", "thinking_level_changed",
        "compaction_start", "compaction_end", "auto_retry_start", "auto_retry_end",
        "summarization_retry_scheduled", "summarization_retry_attempt_start", "summarization_retry_finished",
        "bash_execution_update", "extension_error",
      ].sort(),
    );
  });
});
