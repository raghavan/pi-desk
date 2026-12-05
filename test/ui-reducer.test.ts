import { describe, expect, it } from "vitest";
import { canPrompt, initialUiState, isBusy, isPending, uiReducer } from "../src/client/state/ui-reducer.ts";
import type { UiAction, UiState } from "../src/client/state/ui-reducer.ts";
import { PROTOCOL_VERSION } from "../src/shared/protocol.ts";
import type { ServerMsg } from "../src/shared/protocol.ts";
import type { AppAction } from "../src/shared/state/app-state.ts";
import { ev, ready, textDelta } from "./helpers/events.ts";

const fold = (state: UiState, ...actions: UiAction[]) => actions.reduce(uiReducer, state);
const server = (msg: ServerMsg): UiAction => ({ type: "server", msg });
const snapshot = (seq = 10): UiAction => server({ kind: "snapshot", protocol: PROTOCOL_VERSION, seq, state: ready() });
const action = (seq: number, a: AppAction): UiAction => server({ kind: "action", seq, action: a });
const pi = (event: Parameters<typeof ev>[0]): AppAction => ({ type: "pi_event", event: ev(event) });

const connected = () => fold(initialUiState, { type: "conn", status: "open" }, snapshot());

describe("uiReducer: replicating server state", () => {
  it("adopts a snapshot, then applies consecutive actions", () => {
    const s = fold(connected(), action(11, pi({ type: "agent_start" })), action(12, { type: "pi_event", event: textDelta("hi") }));
    expect(s.seq).toBe(12);
    expect(s.app?.run.phase).toBe("running");
    expect(s.app?.timeline).toHaveLength(1);
  });

  it("ignores an action it has already applied", () => {
    const once = fold(connected(), action(11, { type: "pi_event", event: textDelta("hi") }));
    expect(fold(once, action(11, { type: "pi_event", event: textDelta("hi") }))).toBe(once);
  });

  it("on a gap in the sequence: stops applying and asks for a resync", () => {
    const s = fold(connected(), action(13, pi({ type: "agent_start" })), action(14, pi({ type: "agent_start" })));
    expect(s.needsResync).toBe(true);
    expect(s.seq).toBe(10);
    expect(s.app?.run.phase).toBe("idle");
  });

  it("recovers from a gap when the next snapshot arrives", () => {
    const s = fold(connected(), action(13, pi({ type: "agent_start" })), snapshot(20), action(21, pi({ type: "agent_start" })));
    expect(s).toMatchObject({ needsResync: false, seq: 21 });
    expect(s.app?.run.phase).toBe("running");
  });

  it("asks for a resync instead of crashing when an action cannot be applied", () => {
    const bogus = { type: "pi_event", event: { type: "not_a_real_event" } } as unknown as AppAction;
    expect(fold(connected(), action(11, bogus))).toMatchObject({ needsResync: true, seq: 10 });
  });

  it("ignores actions that arrive before the first snapshot", () => {
    expect(fold(initialUiState, action(1, pi({ type: "agent_start" }))).app).toBeNull();
  });

  it("tells the user to reload when the server speaks another protocol version", () => {
    const s = fold(initialUiState, server({ kind: "snapshot", protocol: PROTOCOL_VERSION + 1, seq: 1, state: ready() }));
    expect(s.app).toBeNull();
    expect(s.error).toMatch(/reload/i);
  });
});

describe("uiReducer: requests in flight", () => {
  it("tracks a request until its result arrives", () => {
    const sent = fold(connected(), { type: "sent", reqId: "c1", intent: "prompt" });
    expect(isPending(sent, "prompt")).toBe(true);
    const done = fold(sent, server({ kind: "result", reqId: "c1", ok: true }));
    expect(isPending(done, "prompt")).toBe(false);
    expect(done.error).toBeNull();
  });

  it("shows the reason when a request is refused", () => {
    const s = fold(connected(), { type: "sent", reqId: "c1", intent: "prompt" }, server({ kind: "result", reqId: "c1", ok: false, error: "The agent is not running." }));
    expect(s.error).toBe("The agent is not running.");
    expect(fold(s, { type: "dismiss_error" }).error).toBeNull();
  });

  it("forgets in-flight requests when the connection drops (their results will never come)", () => {
    const s = fold(connected(), { type: "sent", reqId: "c1", intent: "abort" }, { type: "conn", status: "closed" });
    expect(s.inFlight).toEqual({});
    expect(s.conn).toBe("closed");
  });

  it("ignores a result for a request it does not know", () => {
    const s = connected();
    expect(fold(s, server({ kind: "result", reqId: "zzz", ok: false, error: "x" }))).toBe(s);
  });
});

describe("selectors", () => {
  it("allows prompting only when connected, ready and idle", () => {
    expect(canPrompt(initialUiState)).toBe(false);
    expect(canPrompt(connected())).toBe(true);
    expect(canPrompt(fold(connected(), { type: "conn", status: "closed" }))).toBe(false);
    expect(canPrompt(fold(connected(), action(11, pi({ type: "agent_start" }))))).toBe(false);
    expect(canPrompt(fold(connected(), { type: "sent", reqId: "c1", intent: "prompt" }))).toBe(false);
  });

  it("is busy from the moment a prompt is sent until the run settles", () => {
    const sent = fold(connected(), { type: "sent", reqId: "c1", intent: "prompt" });
    expect(isBusy(sent)).toBe(true);
    const running = fold(sent, action(11, pi({ type: "agent_start" })), server({ kind: "result", reqId: "c1", ok: true }));
    expect(isBusy(running)).toBe(true);
    expect(isBusy(fold(running, action(12, pi({ type: "agent_settled", aborted: false }))))).toBe(false);
  });
});
