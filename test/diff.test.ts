import { describe, expect, it } from "vitest";
import { diffStats, newFileRows, parseUnifiedPatch, previewEdits, splitLines } from "../src/client/view-model/diff.ts";
import { loadFixture } from "./helpers/events.ts";

describe("parseUnifiedPatch", () => {
  it("numbers context, removed and added lines from the hunk header", () => {
    const rows = parseUnifiedPatch("--- a.js\n+++ a.js\n@@ -3,3 +3,4 @@\n keep\n-old\n+new 1\n+new 2\n keep too\n");
    expect(rows).toEqual([
      { kind: "context", oldLine: 3, newLine: 3, text: "keep" },
      { kind: "del", oldLine: 4, text: "old" },
      { kind: "add", newLine: 4, text: "new 1" },
      { kind: "add", newLine: 5, text: "new 2" },
      { kind: "context", oldLine: 5, newLine: 6, text: "keep too" },
    ]);
  });

  it("parses the patch Pi's edit tool really produces", () => {
    const end = loadFixture("src/demo/edit-and-bash.jsonl").find((r) => r.kind === "event" && r.event.type === "tool_execution_end");
    const patch = ((end as { event: { result: { details: { patch: string } } } }).event.result.details.patch);
    const rows = parseUnifiedPatch(patch)!;
    expect(diffStats(rows)).toEqual({ added: 3, removed: 2 });
    expect(rows.find((r) => r.kind === "del")).toEqual({ kind: "del", oldLine: 4, text: '  return "Hello, " + name;' });
    expect(rows.at(-1)).toEqual({ kind: "context", oldLine: 9, newLine: 10, text: "}" });
  });

  it("separates hunks with a gap and restarts the numbering", () => {
    const rows = parseUnifiedPatch("@@ -1,1 +1,1 @@\n-a\n+b\n@@ -40,1 +40,2 @@\n x\n+y\n")!;
    expect(rows.map((r) => r.kind)).toEqual(["del", "add", "gap", "context", "add"]);
    expect(rows[3]).toMatchObject({ oldLine: 40, newLine: 40 });
    expect(rows[4]).toMatchObject({ newLine: 41 });
  });

  it("goes by the header's line counts, so a removed line that looks like a file header is still a removed line", () => {
    // The file contained the line "-- a comment"; removing it yields "--- a comment".
    const rows = parseUnifiedPatch("--- q.sql\n+++ q.sql\n@@ -1,2 +1,1 @@\n--- a comment\n select 1;\n")!;
    expect(rows).toEqual([
      { kind: "del", oldLine: 1, text: "-- a comment" },
      { kind: "context", oldLine: 2, newLine: 1, text: "select 1;" },
    ]);
  });

  it("understands the short header form and skips the no-newline remark", () => {
    const rows = parseUnifiedPatch("@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+b\n")!;
    expect(rows).toEqual([
      { kind: "del", oldLine: 1, text: "a" },
      { kind: "add", newLine: 1, text: "b" },
    ]);
  });

  it("returns null for text that is not a patch, so the caller can show it as it is", () => {
    expect(parseUnifiedPatch("")).toBeNull();
    expect(parseUnifiedPatch("Successfully replaced 1 block(s)")).toBeNull();
  });
});

describe("previewEdits", () => {
  it("shows each replacement as removed lines then added lines, without line numbers", () => {
    const rows = previewEdits([
      { oldText: "a\nb", newText: "A" },
      { oldText: "c", newText: "C\nD\n" },
    ]);
    expect(rows).toEqual([
      { kind: "del", text: "a" },
      { kind: "del", text: "b" },
      { kind: "add", text: "A" },
      { kind: "gap", text: "" },
      { kind: "del", text: "c" },
      { kind: "add", text: "C" },
      { kind: "add", text: "D" },
    ]);
  });

  it("copes with arguments the model got wrong", () => {
    expect(previewEdits(undefined)).toEqual([]);
    expect(previewEdits("edits")).toEqual([]);
    expect(previewEdits([null, 3, {}, { oldText: 1 }, { newText: "only new" }])).toEqual([{ kind: "add", text: "only new" }]);
  });
});

describe("newFileRows and splitLines", () => {
  it("numbers every line of a written file", () => {
    expect(newFileRows("one\ntwo\n")).toEqual([
      { kind: "add", newLine: 1, text: "one" },
      { kind: "add", newLine: 2, text: "two" },
    ]);
  });

  it("treats a final newline as the end of the last line, and keeps blank lines", () => {
    expect(splitLines("")).toEqual([]);
    expect(splitLines("a")).toEqual(["a"]);
    expect(splitLines("a\n")).toEqual(["a"]);
    expect(splitLines("a\n\nb\n")).toEqual(["a", "", "b"]);
    expect(splitLines("a\r\nb\r\n")).toEqual(["a", "b"]);
  });
});
