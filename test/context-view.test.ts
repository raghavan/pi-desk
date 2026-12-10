import { describe, expect, it } from "vitest";
import type { TimelineItem, ToolRun } from "../src/shared/state/app-state.ts";
import { conversationSplit, filesRead, formatDollars, instructionReads, shareOf, tokenSplit, toolResults } from "../src/client/view-model/context.ts";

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

describe("what the thread cost", () => {
  const tokens = { input: 282, output: 57_500, cacheRead: 8_300_000, cacheWrite: 378_000, total: 8_735_782 };

  it("counts everything sent to the model, cached or not, and what the cache saved at the model's prices", () => {
    const split = tokenSplit(tokens, { input: 5, cacheRead: 0.5, cacheWrite: 6.25 });
    expect(split.sent).toBe(8_678_282);
    // 8.3M reused at 4.50 less a million, minus 378k saved at 1.25 more a million.
    expect(split.saved).toBeCloseTo(37.35 - 0.4725, 4);
    expect(shareOf(split.reused, split.sent)).toBe("96%");
    expect(shareOf(split.fresh, split.sent)).toBe("<1%");
  });

  it("names no saving without prices, or when the cache has cost more than it saved", () => {
    expect(tokenSplit(tokens, undefined).saved).toBeNull();
    expect(tokenSplit({ ...tokens, cacheRead: 0 }, { input: 5, cacheRead: 0.5, cacheWrite: 6.25 }).saved).toBeNull();
  });

  it("writes dollars with no more figures than mean something", () => {
    expect([4.708, 0.0432, 123.4].map(formatDollars)).toEqual(["$4.71", "$0.043", "$123"]);
  });
});

describe("instruction files Pi read during the thread", () => {
  it("lists each AGENTS.md or CLAUDE.md it opened once, by its whole path, and not the ones it was handed", () => {
    const reads = instructionReads(
      byId([run("1", "read", { path: "pkg/AGENTS.md" }, 400), run("2", "read", { path: "/Users/me/p/./pkg/AGENTS.md" }, 800), run("3", "read", { path: "~/other/CLAUDE.md" }, 40), run("4", "read", { path: "AGENTS.md" }, 40), run("5", "read", { path: "notes.md" }, 40), run("6", "bash", { command: "cat AGENTS.md" }, 40)]),
      [],
      "/Users/me/p",
      ["/Users/me/p/AGENTS.md"],
    );
    expect(reads.map((r) => [r.path, r.from, r.tokens])).toEqual([
      ["/Users/me/other/CLAUDE.md", "other", 10],
      ["/Users/me/p/pkg/AGENTS.md", "pkg", 200],
    ]);
  });
});
