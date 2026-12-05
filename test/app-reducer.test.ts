import { describe, expect, it } from "vitest";
import { appReducer } from "../src/shared/state/app-reducer.ts";
import { initialAppState } from "../src/shared/state/app-state.ts";
import type { AppState, AssistantItem } from "../src/shared/state/app-state.ts";
import { apply, asMessages, assistantMessage, deepFreeze, ev, loadFixture, ready, run, textDelta, update, userMessage } from "./helpers/events.ts";

const assistants = (s: AppState) => s.timeline.filter((it): it is AssistantItem => it.kind === "assistant");
const lastAssistant = (s: AppState) => assistants(s).at(-1)!;
const textOf = (item: AssistantItem) => item.blocks.map((b) => (b.type === "toolCall" ? "" : b.text)).join("");

/** One ordinary turn, up to (not including) the end of the assistant message. */
const turnStart = [
  ev({ type: "agent_start" }),
  ev({ type: "turn_start" }),
  ev({ type: "message_start", message: userMessage("hi") }),
  ev({ type: "message_end", message: userMessage("hi") }),
  ev({ type: "message_start", message: assistantMessage("", { stopReason: "pending" }) }),
];

describe("appReducer: streaming a reply", () => {
  it("shows the user message once, although Pi sends both a start and an end for it", () => {
    const s = run(ready(), ...turnStart);
    expect(s.timeline.filter((it) => it.kind === "user")).toEqual([{ kind: "user", id: "m1", ts: 1000, text: "hi" }]);
  });

  it("appends text deltas to the open assistant message", () => {
    const s = run(ready(), ...turnStart, update({ type: "text_start", contentIndex: 0 }), textDelta("Hel"), textDelta("lo"));
    expect(lastAssistant(s)).toMatchObject({ status: "streaming", blocks: [{ type: "text", text: "Hello" }] });
    expect(s.streamingId).toBe(lastAssistant(s).id);
    expect(s.run.phase).toBe("running");
  });

  it("replaces reconstructed text with the authoritative content on text_end and message_end", () => {
    let s = run(ready(), ...turnStart, textDelta("Helo"));
    s = run(s, update({ type: "text_end", contentIndex: 0, content: "Hello" }));
    expect(textOf(lastAssistant(s))).toBe("Hello");
    s = run(s, ev({ type: "message_end", message: assistantMessage("Hello, world") }));
    expect(lastAssistant(s)).toMatchObject({ status: "complete", blocks: [{ type: "text", text: "Hello, world" }] });
    expect(s.streamingId).toBeNull();
  });

  it("keeps thinking and text in separate blocks addressed by contentIndex", () => {
    const s = run(
      ready(),
      ...turnStart,
      update({ type: "thinking_delta", contentIndex: 0, delta: "hmm" }),
      textDelta("answer", 1),
      update({ type: "thinking_delta", contentIndex: 0, delta: "…" }),
    );
    expect(lastAssistant(s).blocks).toEqual([
      { type: "thinking", text: "hmm…" },
      { type: "text", text: "answer" },
    ]);
  });

  it("builds a tool-call block from streamed arguments", () => {
    const s = run(
      ready(),
      ...turnStart,
      update({ type: "toolcall_start", contentIndex: 0, id: "call_1", toolName: "bash" }),
      update({ type: "toolcall_delta", contentIndex: 0, delta: '{"command":' }),
      update({ type: "toolcall_delta", contentIndex: 0, delta: '"ls"}' }),
    );
    expect(lastAssistant(s).blocks).toEqual([{ type: "toolCall", toolCallId: "call_1", name: "bash", argsText: '{"command":"ls"}' }]);
    const done = run(s, update({ type: "toolcall_end", contentIndex: 0, toolCall: { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } } }));
    expect(done.timeline.at(-1)).toMatchObject({ blocks: [{ type: "toolCall", args: { command: "ls" } }] });
  });
});

describe("appReducer: run lifecycle", () => {
  it("does NOT go idle on agent_end — only on agent_settled", () => {
    let s = run(ready(), ...turnStart, ev({ type: "message_end", message: assistantMessage("ok") }));
    s = run(s, ev({ type: "agent_end", messages: [], willRetry: true }));
    expect(s.run.phase).toBe("running");
    s = run(s, ev({ type: "agent_settled", aborted: false }));
    expect(s.run).toEqual({ phase: "idle", lastAborted: false });
  });

  it("marks an aborted reply and remembers the run was aborted", () => {
    const s = run(
      ready(),
      ...turnStart,
      textDelta("1\n2"),
      ev({ type: "message_end", message: assistantMessage("1\n2", { stopReason: "aborted" }) }),
      ev({ type: "agent_settled", aborted: true }),
    );
    expect(lastAssistant(s).status).toBe("aborted");
    expect(textOf(lastAssistant(s))).toBe("1\n2");
    expect(s.run).toEqual({ phase: "idle", lastAborted: true });
  });

  it("shows a provider error on the message", () => {
    const s = run(ready(), ...turnStart, ev({ type: "message_end", message: assistantMessage("", { stopReason: "error", errorMessage: "429 rate limited" }) }));
    expect(lastAssistant(s)).toMatchObject({ status: "error", errorMessage: "429 rate limited" });
  });

  it("tracks automatic retries and reports the final failure", () => {
    let s = run(ready(), ev({ type: "agent_start" }), ev({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "529 overloaded" }));
    expect(s.run).toEqual({ phase: "retrying", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "529 overloaded" });
    s = run(s, ev({ type: "auto_retry_end", success: false, attempt: 3, finalError: "still overloaded" }));
    expect(s.timeline.at(-1)).toMatchObject({ kind: "notice", level: "error" });
    expect(s.run.phase).toBe("running"); // still not idle until agent_settled
  });

  it("returns to the phase it interrupted after compaction", () => {
    const idle = run(ready(), ev({ type: "compaction_start", reason: "manual" }));
    expect(idle.run).toMatchObject({ phase: "compacting", resumeTo: "idle" });
    expect(run(idle, ev({ type: "compaction_end", reason: "manual", aborted: false, willRetry: false })).run.phase).toBe("idle");

    const busy = run(ready(), ev({ type: "agent_start" }), ev({ type: "compaction_start", reason: "threshold" }));
    expect(run(busy, ev({ type: "compaction_end", reason: "threshold", aborted: false, willRetry: false })).run.phase).toBe("running");
  });

  it("closes a message that is still open when the run settles, instead of spinning forever", () => {
    const s = run(ready(), ...turnStart, textDelta("partial"), ev({ type: "agent_settled", aborted: false }));
    expect(lastAssistant(s).status).toBe("interrupted");
    expect(s.streamingId).toBeNull();
  });
});

describe("appReducer: failures and odd input", () => {
  it("on a crash mid-stream: keeps the partial text, marks it cut off, and goes idle", () => {
    const streaming = run(ready(), ...turnStart, textDelta("half an ans"));
    const s = appReducer(streaming, {
      type: "agent_status",
      status: { phase: "crashed", code: 1, signal: null, detail: "Pi exited with code 1", stderrTail: "boom" },
    });
    expect(lastAssistant(s)).toMatchObject({ status: "interrupted", blocks: [{ type: "text", text: "half an ans" }] });
    expect(s.run.phase).toBe("idle");
    expect(s.streamingId).toBeNull();
    expect(s.agent.phase).toBe("crashed");
  });

  it("creates the message when deltas arrive without a message_start", () => {
    const s = run(ready(), textDelta("late "), textDelta("joiner"));
    expect(assistants(s)).toHaveLength(1);
    expect(textOf(lastAssistant(s))).toBe("late joiner");
  });

  it("does not duplicate a message when message_end is delivered twice", () => {
    const end = ev({ type: "message_end", message: assistantMessage("done") });
    const s = run(ready(), ...turnStart, textDelta("done"), end, end);
    expect(assistants(s)).toHaveLength(1);
    expect(lastAssistant(s).status).toBe("complete");
  });

  it("appends a message whose start and deltas were never seen", () => {
    const s = run(ready(), ev({ type: "message_end", message: assistantMessage("whole") }));
    expect(textOf(lastAssistant(s))).toBe("whole");
  });

  it("closes the previous message if a new one starts before it ended", () => {
    const s = run(ready(), ...turnStart, textDelta("first"), ev({ type: "message_start", message: assistantMessage("", { timestamp: 3000 }) }));
    expect(assistants(s).map((a) => a.status)).toEqual(["interrupted", "streaming"]);
  });

  it("ignores a nested update type it does not know", () => {
    const before = run(ready(), ...turnStart, textDelta("x"));
    const after = run(before, update({ type: "future_delta", contentIndex: 0 }));
    expect(lastAssistant(after).blocks).toEqual(lastAssistant(before).blocks);
  });

  it("ignores an absurd contentIndex instead of allocating a huge array", () => {
    const s = run(ready(), ...turnStart, textDelta("x", 5_000_000), textDelta("y", -1));
    expect(lastAssistant(s).blocks).toEqual([]);
  });

  it("tolerates message content of an unexpected shape", () => {
    const s = run(ready(), ev({ type: "message_start", message: { role: "user", content: [{ type: "image" }, 42, { type: "text", text: "look" }] } }));
    expect(s.timeline.at(-1)).toMatchObject({ kind: "user", text: "[image]look" });
  });

  it("ignores system and tool-result messages in the timeline (for now)", () => {
    const s = run(ready(), ev({ type: "message_start", message: { role: "system", content: "" } }), ev({ type: "message_end", message: { role: "toolResult", content: [] } }));
    expect(s.timeline).toEqual([]);
  });

  it("counts malformed and unknown records without touching the conversation", () => {
    const s = apply(ready(), { type: "pi_malformed", reason: "invalid JSON", sample: "{oops" }, { type: "pi_unknown", eventType: "future_event" }, { type: "pi_unknown", eventType: "future_event" });
    expect(s.diagnostics).toEqual({ malformed: 1, unknown: 2, last: { reason: "invalid JSON", sample: "{oops" } });
    expect(s.timeline).toEqual([]);
  });

  it("surfaces extension errors as a notice", () => {
    const s = run(ready(), ev({ type: "extension_error", extensionPath: "/x/gate.ts", event: "tool_call", error: "boom" }));
    expect(s.timeline.at(-1)).toMatchObject({ kind: "notice", level: "error" });
  });
});

describe("appReducer: history and session", () => {
  it("rebuilds the timeline from stored messages", () => {
    const s = appReducer(ready(), {
      type: "history_loaded",
      isStreaming: false,
      messages: asMessages([
        { role: "system", content: "" },
        userMessage("q1"),
        assistantMessage("a1"),
        { role: "toolResult", toolCallId: "c", toolName: "bash", content: [], isError: false },
        userMessage("q2", 3000),
        assistantMessage("", { stopReason: "aborted", timestamp: 4000 }),
      ]),
    });
    expect(s.timeline.map((it) => [it.kind, it.kind === "assistant" ? it.status : ""])).toEqual([
      ["user", ""],
      ["assistant", "complete"],
      ["user", ""],
      ["assistant", "aborted"],
    ]);
    expect(new Set(s.timeline.map((it) => it.id)).size).toBe(4);
  });

  it("updates the session name and thinking level from events", () => {
    const base = appReducer(ready(), { type: "agent_status", status: { phase: "ready" }, session: { sessionId: "s1", thinkingLevel: "medium" } });
    const named = run(base, ev({ type: "session_info_changed", name: "refactor" }), ev({ type: "thinking_level_changed", level: "high" }));
    expect(named.session).toEqual({ sessionId: "s1", thinkingLevel: "high", sessionName: "refactor" });
    expect(run(named, ev({ type: "session_info_changed" })).session).toEqual({ sessionId: "s1", thinkingLevel: "high" });
  });
});

describe("appReducer: purity", () => {
  it("never mutates its input state or the action", () => {
    let s = deepFreeze(ready());
    const events = [...turnStart, textDelta("a"), textDelta("b"), ev({ type: "message_end", message: assistantMessage("ab") }), ev({ type: "agent_settled", aborted: false })];
    for (const event of events) {
      s = deepFreeze(appReducer(s, deepFreeze({ type: "pi_event" as const, event })));
    }
    expect(textOf(lastAssistant(s))).toBe("ab");
  });

  it("is deterministic: the same actions give the same state", () => {
    const events = [...turnStart, textDelta("a"), ev({ type: "message_end", message: assistantMessage("a") })];
    expect(run(ready(), ...events)).toEqual(run(ready(), ...events));
  });

  it("leaves untouched timeline items identical (===), so the view can skip re-rendering them", () => {
    const before = run(ready(), ...turnStart, textDelta("a"));
    const after = run(before, textDelta("b"));
    expect(after.timeline[0]).toBe(before.timeline[0]);
    expect(after.timeline.at(-1)).not.toBe(before.timeline.at(-1));
  });
});

describe("appReducer: recorded real Pi sessions", () => {
  const replay = (name: string) => {
    let state = ready();
    let streamedJustBeforeEnd: string | null = null;
    for (const record of loadFixture(name)) {
      expect(record.kind === "event" || record.kind === "response").toBe(true); // nothing malformed or unknown
      if (record.kind !== "event") continue;
      if (record.event.type === "message_end" && record.event.message.role === "assistant") {
        streamedJustBeforeEnd = textOf(lastAssistant(state));
      }
      state = appReducer(state, { type: "pi_event", event: record.event });
    }
    return { state, streamedJustBeforeEnd };
  };

  it("a complete run: deltas reconstruct exactly the final text", () => {
    const { state, streamedJustBeforeEnd } = replay("hello-run.jsonl");
    expect(textOf(lastAssistant(state))).toBe("Hello from Pi.\n1 2 3 4 5");
    expect(streamedJustBeforeEnd).toBe("Hello from Pi.\n1 2 3 4 5");
    expect(lastAssistant(state).status).toBe("complete");
    expect(state.run).toEqual({ phase: "idle", lastAborted: false });
    expect(state.timeline.map((it) => it.kind)).toEqual(["user", "assistant"]);
  });

  it("an aborted run: partial text is kept and the run ends as aborted", () => {
    const { state } = replay("abort-run.jsonl");
    expect(lastAssistant(state).status).toBe("aborted");
    expect(textOf(lastAssistant(state)).startsWith("1\n2")).toBe(true);
    expect(state.run).toEqual({ phase: "idle", lastAborted: true });
  });

  it("initial state starts with the agent 'starting'", () => {
    expect(initialAppState({ cwd: "/p" }).agent.phase).toBe("starting");
  });
});
