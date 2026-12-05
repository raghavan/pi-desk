import { describe, expect, it } from "vitest";
import { MAX_TOOL_OUTPUT_CHARS, appReducer } from "../src/shared/state/app-reducer.ts";
import type { AppState, AssistantItem, ToolRun } from "../src/shared/state/app-state.ts";
import {
  apply,
  asMessages,
  deepFreeze,
  ev,
  loadFixture,
  ready,
  run,
  textResult,
  toolCallMessage,
  toolEnd,
  toolResultMessage,
  toolStart,
  toolUpdate,
  userMessage,
} from "./helpers/events.ts";

const tool = (s: AppState, id: string): ToolRun => {
  const found = s.tools[id];
  if (!found) throw new Error(`no tool run ${id}`);
  return found;
};

describe("appReducer: a tool's life", () => {
  it("is running, with its arguments, once Pi starts it", () => {
    const s = run(ready(), toolStart("c1", "read", { path: "a.txt" }));
    expect(tool(s, "c1")).toEqual({ toolCallId: "c1", name: "read", args: { path: "a.txt" }, status: "running", output: "", clippedChars: 0, images: 0 });
  });

  it("treats each partial result as a snapshot that replaces the previous one", () => {
    // Pi's bash tool re-sends the whole output so far on every update.
    const s = run(
      ready(),
      toolStart("c1", "bash", { command: "make" }),
      toolUpdate("c1", "bash", { content: [] }),
      toolUpdate("c1", "bash", textResult("one\n")),
      toolUpdate("c1", "bash", textResult("one\ntwo\n")),
    );
    expect(tool(s, "c1")).toMatchObject({ status: "running", output: "one\ntwo\n", args: { command: "make" } });
  });

  it("finishes with the final output, the duration and the exit code", () => {
    const s = run(
      ready(),
      toolStart("c1", "bash", { command: "make" }),
      toolUpdate("c1", "bash", textResult("partial")),
      toolEnd("c1", "bash", textResult("all of it\n", { structuredContent: { exit_code: 0 } }), { durationMs: 1234 }),
    );
    expect(tool(s, "c1")).toMatchObject({ status: "done", output: "all of it\n", durationMs: 1234, exitCode: 0, args: { command: "make" } });
  });

  it("records a failure, keeping the tool's message as the output", () => {
    const s = run(ready(), toolStart("c1", "edit", {}), toolEnd("c1", "edit", textResult("Could not find the exact text"), { isError: true }));
    expect(tool(s, "c1")).toMatchObject({ status: "error", output: "Could not find the exact text" });
  });

  it("keeps the patch an edit reports, and Pi's note that it cut the output", () => {
    const patch = "--- a.js\n+++ a.js\n@@ -1 +1 @@\n-old\n+new\n";
    let s = run(ready(), toolEnd("c1", "edit", textResult("ok", { details: { patch, diff: "ignored" } })));
    expect(tool(s, "c1").patch).toBe(patch);

    const details = { truncation: { truncated: true, totalLines: 5000, outputLines: 2000 }, fullOutputPath: "/tmp/full.log" };
    s = run(ready(), toolEnd("c2", "bash", textResult("tail", { details })));
    expect(tool(s, "c2").truncation).toEqual({ totalLines: 5000, outputLines: 2000, fullOutputPath: "/tmp/full.log" });
  });

  it("takes result facts from the newest result only", () => {
    const cut = { truncation: { truncated: true, totalLines: 9, outputLines: 3 } };
    const s = run(ready(), toolStart("c1", "bash"), toolUpdate("c1", "bash", textResult("x", { details: cut })), toolEnd("c1", "bash", textResult("y")));
    expect(tool(s, "c1").truncation).toBeUndefined();
    expect("truncation" in tool(s, "c1")).toBe(false);
  });

  it("counts images instead of keeping them", () => {
    const result = { content: [{ type: "text", text: "a screenshot" }, { type: "image", data: "AAAA", mimeType: "image/png" }] };
    expect(tool(run(ready(), toolEnd("c1", "read", result)), "c1")).toMatchObject({ output: "a screenshot", images: 1 });
  });

  it("bounds how much output one tool can make the app hold", () => {
    const s = run(ready(), toolEnd("c1", "custom", textResult("x".repeat(MAX_TOOL_OUTPUT_CHARS + 50))));
    expect(tool(s, "c1").output).toHaveLength(MAX_TOOL_OUTPUT_CHARS);
    expect(tool(s, "c1").clippedChars).toBe(50);
  });
});

describe("appReducer: tool events out of order, repeated or odd", () => {
  it("never turns a finished tool back into a running one", () => {
    const done = run(ready(), toolStart("c1", "ls"), toolEnd("c1", "ls", textResult("a\nb")));
    const replayed = run(done, toolStart("c1", "ls"), toolUpdate("c1", "ls", textResult("late")));
    expect(replayed).toBe(done);
  });

  it("creates the run from an end whose start was never seen", () => {
    expect(tool(run(ready(), toolEnd("c1", "grep", textResult("hit"))), "c1")).toMatchObject({ name: "grep", status: "done", output: "hit" });
  });

  it("creates the run from an update whose start was never seen", () => {
    expect(tool(run(ready(), toolUpdate("c1", "bash", textResult("hi"))), "c1")).toMatchObject({ status: "running", output: "hi" });
  });

  it("accepts the stored tool result message as a second source for the same fact", () => {
    // Alone: a result whose execution events were missed.
    let s = run(ready(), ev({ type: "message_end", message: toolResultMessage("c1", "read", "text", { durationMs: 4 }) }));
    expect(tool(s, "c1")).toMatchObject({ name: "read", status: "done", output: "text", durationMs: 4 });

    // After the events: same answer, and the arguments are not lost.
    s = run(ready(), toolStart("c1", "read", { path: "a" }), toolEnd("c1", "read", textResult("text")));
    s = run(s, ev({ type: "message_start", message: toolResultMessage("c1", "read", "text") }), ev({ type: "message_end", message: toolResultMessage("c1", "read", "text") }));
    expect(tool(s, "c1")).toMatchObject({ status: "done", output: "text", args: { path: "a" } });
    expect(s.timeline).toHaveLength(0); // a tool result is not a chat message
  });

  it("survives results that are not shaped like results", () => {
    for (const result of [undefined, null, "text", 42, [], { content: "nope" }, { content: [null, 7, { type: "text" }] }, { details: "x" }]) {
      const s = run(ready(), toolEnd("c1", "custom", result));
      expect(tool(s, "c1")).toMatchObject({ status: "done", output: "", images: 0 });
    }
  });

  it("treats an id that is also an Object property name as an ordinary key", () => {
    const s = run(ready(), toolStart("constructor", "ls"), toolStart("__proto__", "ls"), toolEnd("constructor", "ls", textResult("x")));
    expect(tool(s, "constructor").status).toBe("done");
    expect(Object.keys(s.tools).sort()).toEqual(["__proto__", "constructor"]);
    expect(Object.getPrototypeOf(s.tools)).toBe(Object.prototype);

    // The same holds on the paths that rebuild the whole map.
    const settled = run(s, ev({ type: "agent_settled", aborted: false }));
    expect(Object.keys(settled.tools).sort()).toEqual(["__proto__", "constructor"]);
    expect(Object.getOwnPropertyDescriptor(settled.tools, "__proto__")?.value).toMatchObject({ status: "interrupted" });
    const loaded = appReducer(ready(), { type: "history_loaded", messages: asMessages([toolResultMessage("__proto__", "ls", "a")]), isStreaming: false });
    expect(Object.keys(loaded.tools)).toEqual(["__proto__"]);
    // ...and across the wire to the browser.
    expect(Object.keys((JSON.parse(JSON.stringify(settled)) as AppState).tools).sort()).toEqual(["__proto__", "constructor"]);
  });
});

describe("appReducer: tools when a run ends", () => {
  it("marks tools still running as interrupted when Pi settles", () => {
    const s = run(ready(), ev({ type: "agent_start" }), toolStart("c1", "bash"), toolStart("c2", "ls"), toolEnd("c2", "ls", textResult("a")));
    const settled = run(s, ev({ type: "agent_settled", aborted: true }));
    expect(tool(settled, "c1").status).toBe("interrupted");
    expect(tool(settled, "c2").status).toBe("done");
  });

  it("marks them as interrupted when the agent process dies", () => {
    const s = run(ready(), toolStart("c1", "bash"), toolUpdate("c1", "bash", textResult("so far")));
    const crashed = appReducer(s, { type: "agent_status", status: { phase: "crashed", code: 1, signal: null, detail: "", stderrTail: "" } });
    expect(tool(crashed, "c1")).toMatchObject({ status: "interrupted", output: "so far" });
  });

  it("rebuilds tool results from a stored session and forgets the old ones", () => {
    const before = run(ready(), toolStart("old", "ls"));
    const history = asMessages([
      userMessage("list"),
      toolCallMessage("c1", "ls", { path: "." }),
      toolResultMessage("c1", "ls", "a\nb"),
      toolCallMessage("c2", "read", { path: "gone" }, { timestamp: 2600 }),
      toolResultMessage("c2", "read", "ENOENT", { isError: true }),
    ]);
    const s = appReducer(before, { type: "history_loaded", messages: history, isStreaming: false });
    expect(Object.keys(s.tools)).toEqual(["c1", "c2"]);
    expect(tool(s, "c1")).toMatchObject({ status: "done", output: "a\nb" });
    expect(tool(s, "c2")).toMatchObject({ status: "error", output: "ENOENT" });
    expect(s.timeline.map((it) => it.kind)).toEqual(["user", "assistant", "assistant"]);
  });
});

describe("appReducer: tools and purity", () => {
  it("does not mutate its input", () => {
    let s = deepFreeze(ready());
    const events = [toolStart("c1", "bash"), toolUpdate("c1", "bash", textResult("a")), toolEnd("c1", "bash", textResult("b")), ev({ type: "agent_settled", aborted: false })];
    for (const event of events) s = deepFreeze(appReducer(s, { type: "pi_event", event }));
    expect(tool(s, "c1").status).toBe("done");
  });

  it("keeps untouched tool runs identical, so their cards need not re-render", () => {
    const s = run(ready(), toolEnd("c1", "ls", textResult("a")), toolStart("c2", "bash"));
    const next = run(s, toolUpdate("c2", "bash", textResult("x")));
    expect(next.tools["c1"]).toBe(s.tools["c1"]);
    expect(next.tools["c2"]).not.toBe(s.tools["c2"]);
    expect(next.timeline).toBe(s.timeline);
  });
});

describe("appReducer: recorded sessions with tools", () => {
  const replay = (name: string) => {
    let s = deepFreeze(ready());
    for (const record of loadFixture(name)) {
      if (record.kind === "event") s = deepFreeze(appReducer(s, { type: "pi_event", event: record.event }));
      else if (record.kind !== "response") throw new Error(`unexpected ${record.kind} record in ${name}`);
    }
    return s;
  };
  const calls = (s: AppState) =>
    s.timeline.filter((it): it is AssistantItem => it.kind === "assistant").flatMap((it) => it.blocks.filter((b) => b.type === "toolCall"));

  it("a real Pi run with ls, read and grep ends with three finished tools and an answer", () => {
    const s = replay("tools-run.jsonl");
    expect(s.run).toEqual({ phase: "idle", lastAborted: false });
    expect(calls(s).map((c) => c.name)).toEqual(["ls", "read", "grep"]);
    // Every call in the timeline is joined to a result by its id.
    expect(calls(s).map((c) => s.tools[c.toolCallId]?.status)).toEqual(["done", "done", "done"]);
    expect(Object.values(s.tools).map((t) => t.output)).toEqual(["notes.txt\nsrc/", "alpha\nbravo\ncharlie\n", 'greet.js:2:   return "Hello, " + name;']);
    expect(tool(s, calls(s)[1]!.toolCallId).args).toEqual({ path: "/tmp/project/notes.txt", offset: null, limit: null });
    expect(s.timeline.at(-1)).toMatchObject({ kind: "assistant", status: "complete", blocks: [{ type: "text", text: "The second line of `notes.txt` is “bravo”." }] });
    expect(s.diagnostics).toEqual({ malformed: 0, unknown: 0 });
  });

  it("the demo recording shows an applied edit, a long command, two failures and a write", () => {
    const s = replay("src/demo/edit-and-bash.jsonl");
    const runs = calls(s).map((c) => tool(s, c.toolCallId));
    expect(runs.map((r) => `${r.name}:${r.status}`)).toEqual(["edit:done", "bash:done", "bash:error", "edit:error", "write:done"]);
    expect(runs[0]!.patch).toContain("@@ -1,9 +1,10 @@");
    expect(runs[1]!.output.split("\n")).toHaveLength(32); // 30 checks, a summary, a final newline
    expect(runs[2]).toMatchObject({ exitCode: 3 });
    expect(runs[2]!.output).toContain("Command exited with code 3");
    expect(runs[3]!.patch).toBeUndefined();
  });

  it("the state is plain JSON: what the browser receives is what the server has", () => {
    for (const name of ["tools-run.jsonl", "src/demo/edit-and-bash.jsonl"]) {
      const s = replay(name);
      expect(JSON.parse(JSON.stringify(s))).toStrictEqual(s);
    }
  });
});

describe("apply helper sanity", () => {
  it("history then live events for the same tool do not duplicate it", () => {
    const history = asMessages([toolCallMessage("c1", "ls", {}), toolResultMessage("c1", "ls", "a")]);
    const s = apply(ready(), { type: "history_loaded", messages: history, isStreaming: false }, { type: "pi_event", event: toolEnd("c1", "ls", textResult("a")) });
    expect(Object.keys(s.tools)).toEqual(["c1"]);
  });
});

describe("appReducer: permission questions", () => {
  const request = (requestId: string, toolCallId = "c1") => ({ requestId, toolCallId, toolName: "bash", kind: "command" as const, command: "npm test" });

  it("keeps open questions in order, one per id", () => {
    let s = apply(ready(), { type: "permission_requested", request: request("d1") }, { type: "permission_requested", request: request("d2", "c2") });
    expect(s.permissions.map((p) => p.requestId)).toEqual(["d1", "d2"]);
    const again = appReducer(s, { type: "permission_requested", request: request("d1") });
    expect(again).toBe(s);
    s = appReducer(s, { type: "permission_closed", requestId: "d1" });
    expect(s.permissions.map((p) => p.requestId)).toEqual(["d2"]);
    expect(appReducer(s, { type: "permission_closed", requestId: "unknown" })).toBe(s);
  });

  it("has no open questions once Pi is idle, has died, or a session was loaded", () => {
    const open = apply(ready(), { type: "permission_requested", request: request("d1") });
    expect(run(open, ev({ type: "agent_settled", aborted: true })).permissions).toEqual([]);
    expect(appReducer(open, { type: "agent_status", status: { phase: "crashed", code: 1, signal: null, detail: "", stderrTail: "" } }).permissions).toEqual([]);
    expect(appReducer(open, { type: "history_loaded", messages: [], isStreaming: false }).permissions).toEqual([]);
  });

  it("records on whose authority a tool ran, and keeps it through later results", () => {
    let s = run(ready(), toolStart("c1", "bash", { command: "npm test" }));
    s = appReducer(s, { type: "tool_permission", toolCallId: "c1", decision: "once" });
    expect(tool(s, "c1")).toMatchObject({ status: "running", permission: "once" });
    s = run(s, toolUpdate("c1", "bash", textResult("...")), toolEnd("c1", "bash", textResult("ok")));
    s = run(s, ev({ type: "message_end", message: toolResultMessage("c1", "bash", "ok") }));
    expect(tool(s, "c1")).toMatchObject({ status: "done", output: "ok", permission: "once", args: { command: "npm test" } });
  });

  it("accepts the decision for a call that has already ended (a blocked call ends at once)", () => {
    let s = run(ready(), toolStart("c1", "read", { path: "/etc/hosts" }), toolEnd("c1", "read", textResult("outside"), { isError: true }));
    s = appReducer(s, { type: "tool_permission", toolCallId: "c1", decision: "blocked" });
    expect(tool(s, "c1")).toMatchObject({ status: "error", permission: "blocked", output: "outside" });
  });
});
