import { describe, expect, it } from "vitest";
import type { TimelineItem, ToolRun } from "../src/shared/state/app-state.ts";
import { conversationSplit, filesRead, toolResults } from "../src/client/view-model/context.ts";

const run = (toolCallId: string, name: string, args: unknown, chars: number): ToolRun => ({ toolCallId, name, args, status: "done", output: "x".repeat(chars), clippedChars: 0, images: 0 });
const byId = (runs: ToolRun[]): Record<string, ToolRun> => Object.fromEntries(runs.map((r) => [r.toolCallId, r]));

describe("what a part of the context is made of", () => {
  it("splits the conversation by who wrote it, the longest message first, and counts a call's arguments as Pi's", () => {
    const timeline: TimelineItem[] = [
      { kind: "user", id: "u1", text: "short\nsecond line" },
      {
        kind: "assistant",
        id: "a1",
        status: "complete",
        blocks: [
          { type: "text", text: "Here is the plan.\nMore." },
          { type: "toolCall", toolCallId: "t1", name: "read", argsText: "y".repeat(400) },
        ],
      },
      { kind: "assistant", id: "a2", status: "complete", blocks: [{ type: "toolCall", toolCallId: "t2", name: "bash", argsText: "{}" }] },
    ];
    const split = conversationSplit(timeline);
    expect(split.yours.count).toBe(1);
    expect(split.pis.count).toBe(2);
    expect(split.messages.map((m) => [m.key, m.title, m.note])).toEqual([
      ["a1", "Pi", "Here is the plan."],
      ["u1", "You", "short"],
      ["a2", "Pi", "1 tool call"],
    ]);
    expect(split.pis.tokens).toBeGreaterThan(100);
  });

  it("lists files read once each, with every read of a file added up, the largest first", () => {
    const files = filesRead(byId([run("1", "read", { path: "/p/a.ts" }, 400), run("2", "read", { path: "/p/b.ts" }, 2000), run("3", "read", { path: "/p/a.ts" }, 400), run("4", "bash", { command: "ls" }, 9000)]), [], "/p");
    expect(files.map((f) => [f.title, f.note, f.tokens])).toEqual([
      ["b.ts", "", 500],
      ["a.ts", "read 2 times", 200],
    ]);
  });

  it("names a file by the call in the conversation when the result does not carry its arguments", () => {
    const timeline: TimelineItem[] = [{ kind: "assistant", id: "a1", status: "complete", blocks: [{ type: "toolCall", toolCallId: "1", name: "read", argsText: "", args: { path: "/p/c.ts" } }] }];
    expect(filesRead(byId([run("1", "read", undefined, 40)]), timeline, "/p").map((f) => f.title)).toEqual(["c.ts"]);
  });

  it("adds up every other tool's results by tool, and lists the single results that returned something", () => {
    const results = toolResults(byId([run("1", "bash", { command: "npm test" }, 4000), run("2", "bash", { command: "true" }, 0), run("3", "grep", { pattern: "x" }, 800), run("4", "read", { path: "/p/a.ts" }, 9000)]), [], "/p");
    expect(results.byTool.map((t) => [t.title, t.note, t.tokens])).toEqual([
      ["bash", "2 calls", 1000],
      ["grep", "1 call", 200],
    ]);
    expect(results.results.map((r) => r.key)).toEqual(["1", "3"]);
  });
});
