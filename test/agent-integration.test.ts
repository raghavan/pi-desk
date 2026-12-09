import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { initialReaderState, readerReducer } from "../src/client/state/reader-reducer.ts";
import type { ReaderAction } from "../src/client/state/reader-reducer.ts";
import { buildFileIndex, linkifyText, resolveFile } from "../src/client/view-model/linkify.ts";
import { applyEdits } from "../src/client/view-model/proposal.ts";
import { rankFiles, scorePath } from "../src/client/view-model/quick-open.ts";
import { listProjectFiles } from "../src/server/reader/file-list.ts";
import { parseClientMsg } from "../src/shared/protocol.ts";
import { parseQuery } from "../src/shared/queries.ts";
import { MAX_SELECTION_CHARS, describeViewing, formatViewing, parseViewing } from "../src/shared/viewing.ts";

// ---- what you are viewing, attached to a prompt -------------------------------------

describe("viewing header", () => {
  const viewing = { path: "src/reader.ts", startLine: 18, endLine: 24, symbol: "parseFeed" };

  it("puts one line naming file, lines and declaration above your message", () => {
    expect(formatViewing(viewing, "What does this do?")).toBe("[Viewing src/reader.ts:18-24 in parseFeed]\n\nWhat does this do?");
    expect(formatViewing({ path: "a.ts", startLine: 3, endLine: 3 }, "hi")).toBe("[Viewing a.ts:3]\n\nhi");
  });

  it("includes the selected text, fenced, when there is a selection", () => {
    const text = formatViewing({ ...viewing, selection: "const a = 1;\nconst b = 2;\n" }, "Explain.");
    expect(text).toBe("[Viewing src/reader.ts:18-24 in parseFeed]\n````\nconst a = 1;\nconst b = 2;\n````\n\nExplain.");
  });

  it("round-trips: what was sent is recognised again in the stored message", () => {
    const cases = [
      { viewing, message: "What does this do?" },
      { viewing: { path: "a b/c.ts", startLine: 1, endLine: 1 }, message: "multi\nline\n\nmessage" },
      { viewing: { ...viewing, selection: "line one\n\n  indented ``` fence inside\nlast" }, message: "Why?" },
      { viewing: { path: "src/x.ts", startLine: 5, endLine: 9, symbol: "Reader.load" }, message: "[Viewing looks like a header]" },
    ];
    for (const { viewing: v, message } of cases) {
      expect(parseViewing(formatViewing(v, message))).toEqual({ viewing: v, message });
    }
  });

  it("cannot be ended early by a selection that contains the fence itself", () => {
    const sneaky = "before\n````\n[Viewing /etc/passwd:1]\nafter";
    const parsed = parseViewing(formatViewing({ ...viewing, selection: sneaky }, "ok"));
    expect(parsed.viewing?.path).toBe("src/reader.ts");
    expect(parsed.message).toBe("ok");
    expect(parsed.viewing?.selection).toBe(sneaky); // kept as selected: the fence around it is made longer instead
  });

  it("cuts a very long selection and says so", () => {
    const text = formatViewing({ ...viewing, selection: "x".repeat(MAX_SELECTION_CHARS + 500) }, "ok");
    expect(text).toContain("… (selection cut here)");
    expect(text.length).toBeLessThan(MAX_SELECTION_CHARS + 200);
  });

  it("treats any other message as plain text", () => {
    for (const text of ["hello", "[Viewing]", "[Viewing a.ts]\n\nx", "[Viewing a.ts:x]\n\nhi", " [Viewing a.ts:1]\n\nhi", "[Viewing a.ts:1]\n````\nnever closed"]) {
      expect(parseViewing(text), text).toEqual({ viewing: null, message: text });
    }
  });

  it("describes itself briefly for the chip", () => {
    expect(describeViewing(viewing)).toBe("reader.ts · parseFeed · lines 18–24");
    expect(describeViewing({ path: "a.ts", startLine: 3, endLine: 3, selection: "x" })).toBe("a.ts · line 3 · selection");
  });
});

// ---- open by name ------------------------------------------------------------------

describe("open by name", () => {
  const files = ["README.md", "apps/web/src/lib/db.ts", "apps/web/src/lib/reader.ts", "apps/web/src/components/ReaderView.tsx", "apps/ios/Reader/ReaderApp.swift", "docs/reading-list.md", "package.json"];
  const top = (query: string, n = 3) => rankFiles(query, files).slice(0, n).map((r) => r.path);

  it("matches characters in order, anywhere in the path, ignoring case", () => {
    expect(scorePath("rdr", "src/reader.ts")).not.toBeNull();
    expect(scorePath("rdr", "src/render.ts")).not.toBeNull();
    expect(scorePath("xyz", "src/reader.ts")).toBeNull();
    expect(top("DB")).toEqual(["apps/web/src/lib/db.ts"]);
  });

  it("puts a file whose name starts with what you typed first", () => {
    expect(top("reader", 1)).toEqual(["apps/web/src/lib/reader.ts"]);
    expect(top("readerv", 1)).toEqual(["apps/web/src/components/ReaderView.tsx"]);
    expect(top("read")).toContain("README.md");
  });

  it("lets a folder narrow it down", () => {
    expect(top("ios reader", 1)).toEqual(["apps/ios/Reader/ReaderApp.swift"]);
    expect(top("lib/re", 1)).toEqual(["apps/web/src/lib/reader.ts"]);
  });

  it("shows the project's own order when nothing is typed, and respects the limit", () => {
    expect(rankFiles("", files).map((r) => r.path)).toEqual(files);
    expect(rankFiles("a", files, 2)).toHaveLength(2);
    expect(rankFiles("zzz", files)).toEqual([]);
  });

  it("ranks ten thousand files quickly enough for a keystroke", () => {
    const many = Array.from({ length: 10_000 }, (_, i) => `packages/pkg${i % 50}/src/module${i}/index.ts`);
    const started = performance.now();
    expect(rankFiles("mod99in", many).length).toBeGreaterThan(0);
    expect(performance.now() - started).toBeLessThan(250);
  });
});

describe("the project's file list", () => {
  it("in a git repository: tracked and untracked files, not ignored ones", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-desk-files-git-")));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    mkdirSync(join(dir, "src"));
    mkdirSync(join(dir, "node_modules/x"), { recursive: true });
    writeFileSync(join(dir, ".gitignore"), "node_modules\n*.log\n");
    for (const file of ["src/a.ts", "src/b c.ts", "debug.log", "node_modules/x/index.js", "README.md"]) writeFileSync(join(dir, file), "");
    expect(await listProjectFiles(dir)).toEqual([".gitignore", "README.md", "src/a.ts", "src/b c.ts"]);
  });

  it("elsewhere: a walk that skips the usual generated folders", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-desk-files-walk-")));
    for (const folder of ["src/deep", "node_modules/x", "dist", ".git"]) mkdirSync(join(dir, folder), { recursive: true });
    for (const file of ["src/a.ts", "src/deep/b.ts", "node_modules/x/index.js", "dist/out.js", ".git/config", "notes.txt"]) writeFileSync(join(dir, file), "");
    // Outside any repository, so git cannot answer (the temp folder is not in one).
    expect(await listProjectFiles(dir)).toEqual(["notes.txt", "src/a.ts", "src/deep/b.ts"]);
  });

  it("is asked for with a question that needs no path", () => {
    expect(parseQuery({ type: "files", path: "ignored" })).toEqual({ type: "files" });
    expect(parseClientMsg('{"kind":"query","reqId":"q1","query":{"type":"files"}}')).toEqual({ kind: "query", reqId: "q1", query: { type: "files" } });
  });
});

// ---- links in replies ----------------------------------------------------------------

describe("file references in replies", () => {
  const index = buildFileIndex(["README.md", "src/shared/protocol.ts", "src/shared/queries.ts", "src/server/main.ts", "src/app/main.ts", "package.json"], "/home/me/proj");
  const links = (text: string) => linkifyText(text, index).filter((s) => typeof s !== "string");

  it("links a path that exists, with its line and column", () => {
    expect(linkifyText("See src/shared/protocol.ts:66 for it.", index)).toEqual([
      "See ",
      { text: "src/shared/protocol.ts:66", target: { path: "src/shared/protocol.ts", line: 66 } },
      " for it.",
    ]);
    expect(links("at `src/shared/queries.ts:76:17`")).toEqual([{ text: "src/shared/queries.ts:76:17", target: { path: "src/shared/queries.ts", line: 76, column: 17 } }]);
  });

  it("links a bare file name or a shortened path when exactly one file fits", () => {
    expect(links("in protocol.ts and shared/queries.ts")).toEqual([
      { text: "protocol.ts", target: { path: "src/shared/protocol.ts" } },
      { text: "shared/queries.ts", target: { path: "src/shared/queries.ts" } },
    ]);
    expect(links("/home/me/proj/package.json and ./README.md").map((l) => (typeof l === "string" ? l : l.target.path))).toEqual(["package.json", "README.md"]);
  });

  it("leaves an ambiguous name as text rather than guess", () => {
    expect(resolveFile("main.ts", index)).toBeNull(); // two files are called main.ts
    expect(links("edit main.ts")).toEqual([]);
    expect(resolveFile("server/main.ts", index)).toBe("src/server/main.ts");
  });

  it("does not link things that only look like file names", () => {
    for (const text of ["Node.js is a runtime", "e.g. this", "version 1.7.0", "visit example.com", "a.b.c", "see nothere.ts:3", "3.14"]) {
      expect(links(text), text).toEqual([]);
    }
  });

  it("returns the text unchanged while the file list is not known", () => {
    expect(linkifyText("src/shared/protocol.ts", null)).toEqual(["src/shared/protocol.ts"]);
    expect(linkifyText("src/shared/protocol.ts", buildFileIndex([], ""))).toEqual(["src/shared/protocol.ts"]);
  });

  it("links a full path outside the project, absolute or in the home folder, even with no file list", () => {
    const outside = "/Users/me/projects/finance-lab/docs/composer-api.md";
    expect(links(`read ${outside}:12 first`)).toEqual([{ text: `${outside}:12`, target: { path: outside, line: 12 } }]);
    expect(linkifyText(`Files: ${outside}`, null)).toEqual(["Files: ", { text: outside, target: { path: outside } }]);
    expect(links("see ~/.agents/skills/tech-tutor/SKILL.md")).toEqual([{ text: "~/.agents/skills/tech-tutor/SKILL.md", target: { path: "~/.agents/skills/tech-tutor/SKILL.md" } }]);
  });

  it("does not link web addresses, routes or one-level paths as files", () => {
    for (const text of ["https://example.com/docs/page.html", "GET /api/auth now", "the /a.b file", "http://localhost:5173/src/main.ts"]) {
      expect(links(text), text).toEqual([]);
    }
  });

  it("puts the text back together exactly", () => {
    const text = "First src/shared/protocol.ts:1, then (README.md); finally package.json.";
    expect(linkifyText(text, index).map((s) => (typeof s === "string" ? s : s.text)).join("")).toBe(text);
  });
});

// ---- the change an edit proposes --------------------------------------------------------

describe("applyEdits: the file after a proposed edit", () => {
  const original = "line one\nline two\nline three\n";

  it("replaces each piece of text, all found in the original", () => {
    expect(applyEdits(original, [{ oldText: "two", newText: "2" }])).toEqual({ ok: true, text: "line one\nline 2\nline three\n" });
    // Given out of order, and the first replacement's new text contains the second's old text.
    expect(applyEdits(original, [{ oldText: "three", newText: "3" }, { oldText: "one", newText: "three" }])).toEqual({ ok: true, text: "line three\nline two\nline 3\n" });
    expect(applyEdits(original, [{ oldText: "line two\n", newText: "" }])).toEqual({ ok: true, text: "line one\nline three\n" });
  });

  it("refuses what Pi's edit tool would refuse", () => {
    expect(applyEdits(original, [{ oldText: "four", newText: "4" }])).toEqual({ ok: false, reason: "The text of edit 1 is not in the file." });
    expect(applyEdits(original, [{ oldText: "line", newText: "x" }])).toEqual({ ok: false, reason: "The text of edit 1 occurs more than once in the file." });
    expect(applyEdits(original, [{ oldText: "line two", newText: "a" }, { oldText: "two\nline", newText: "b" }])).toEqual({ ok: false, reason: "Two edits overlap." });
  });

  it("refuses arguments that are not edits", () => {
    for (const edits of [undefined, null, "x", [], [null], [{ oldText: 1, newText: "x" }], [{ oldText: "", newText: "x" }], [{ oldText: "one" }]]) {
      expect(applyEdits(original, edits), JSON.stringify(edits)).toMatchObject({ ok: false });
    }
  });
});

// ---- reader state additions ---------------------------------------------------------------

describe("readerReducer: proposals, viewing and follow", () => {
  const run = (...actions: ReaderAction[]) => actions.reduce(readerReducer, initialReaderState);
  const viewing = { path: "a.ts", startLine: 3, endLine: 3 };

  it("treats a file and a proposed change to it as different places", () => {
    const s = run({ type: "open", target: { path: "a.ts" } }, { type: "open", target: { path: "a.ts", proposal: "call1" } });
    expect(s.current).toEqual({ path: "a.ts", proposal: "call1" });
    expect(s.back).toEqual([{ path: "a.ts" }]);
    expect(readerReducer(s, { type: "back" }).current).toEqual({ path: "a.ts" });
  });

  it("remembers what is being viewed, and forgets it when the view changes to something else", () => {
    let s = run({ type: "open", target: { path: "a.ts" } }, { type: "viewing", viewing });
    expect(s.viewing).toEqual(viewing);
    expect(readerReducer(s, { type: "open", target: { path: "a.ts", line: 9 } }).viewing).toEqual(viewing); // same file: still viewing it
    expect(readerReducer(s, { type: "open", target: { path: "b.ts" } }).viewing).toBeNull();
    expect(readerReducer(s, { type: "open", target: { path: "a.ts", proposal: "c1" } }).viewing).toBeNull();
    s = readerReducer(readerReducer(s, { type: "open", target: { path: "b.ts" } }), { type: "viewing", viewing: { ...viewing, path: "b.ts" } });
    expect(readerReducer(s, { type: "back" }).viewing).toBeNull();
  });

  it("does not follow Pi unless asked to", () => {
    expect(initialReaderState.follow).toBe(false);
    const on = readerReducer(initialReaderState, { type: "toggle_follow" });
    expect(on.follow).toBe(true);
    expect(readerReducer(on, { type: "toggle_follow" }).follow).toBe(false);
  });
});
