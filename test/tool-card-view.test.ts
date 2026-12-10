/**
 * The card components, rendered to HTML without a browser. These check the
 * wiring between state and markup; the wording itself is covered by the
 * view-model tests.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Timeline } from "../src/client/view/Timeline.tsx";
import { ToolCard } from "../src/client/view/ToolCard.tsx";
import type { AssistantStatus, Block, PermissionRequest, ToolRun } from "../src/shared/state/app-state.ts";

type Call = Extract<Block, { type: "toolCall" }>;
const CWD = "/home/me/proj";

const call = (name: string, args: unknown, extra: Partial<Call> = {}): Call => ({ type: "toolCall", toolCallId: "c1", name, argsText: JSON.stringify(args), args, ...extra });
const ran = (name: string, extra: Partial<ToolRun> = {}): ToolRun => ({ toolCallId: "c1", name, status: "done", output: "", clippedChars: 0, images: 0, ...extra });

function render(block: Call, run: ToolRun | undefined, messageStatus: AssistantStatus = "complete", live = false, permission?: PermissionRequest): string {
  return renderToStaticMarkup(createElement(ToolCard, { block, run, messageStatus, live, cwd: CWD, permission, onPermission: () => {} }));
}
/** Visible text, tags removed. */
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#x27;/g, "'").replace(/\s+/g, " ");

describe("ToolCard", () => {
  it("shows name, arguments, status and result of a finished search", () => {
    const html = render(call("grep", { pattern: "TODO", path: `${CWD}/src` }), ran("grep", { output: "a.ts:1: TODO one\nb.ts:9: TODO two" }));
    expect(html).toContain('class="tool tool-done"');
    expect(text(html)).toContain('grep "TODO" in src 2 lines');
    expect(text(html)).toContain("a.ts:1: TODO one b.ts:9: TODO two");
  });

  it("hides a file's contents until asked, but says how much was read", () => {
    const html = render(call("read", { path: `${CWD}/notes.txt` }), ran("read", { output: "alpha\nbravo\ncharlie\n" }));
    expect(text(html)).toContain("read notes.txt 3 lines");
    expect(html).not.toContain("bravo");
    expect(text(html)).toContain("Show 3 lines");
  });

  it("renders a finished edit as a numbered diff with change counts", () => {
    const patch = "--- a.js\n+++ a.js\n@@ -1,2 +1,2 @@\n keep\n-old line\n+new line\n";
    const html = render(call("edit", { path: `${CWD}/a.js`, edits: [{ oldText: "old line", newText: "new line" }] }), ran("edit", { output: "Successfully replaced 1 block(s)", patch }));
    expect(html).toContain('class="diff numbered"');
    expect(html).toContain('<div class="diff-row del" role="row"><span class="ln" role="cell">2</span><span class="ln" role="cell"></span>');
    expect(html).toContain('<div class="diff-row add" role="row"><span class="ln" role="cell"></span><span class="ln" role="cell">2</span>');
    expect(text(html)).toContain("+1 −1");
    expect(html).not.toContain("Successfully replaced"); // the diff is the result
  });

  it("before an edit has run, shows what it proposes and says it is not applied", () => {
    const html = render(call("edit", { path: "a.js", edits: [{ oldText: "old", newText: "new" }] }), undefined, "complete", true);
    expect(html).toContain('class="tool tool-queued"');
    expect(text(html)).toContain("Proposed change (not applied yet):");
    expect(html).toContain('class="diff"'); // no line numbers: the tool has not read the file
    expect(text(html)).toContain("waiting to start");
  });

  it("shows a failed edit's error, the attempted change, and no change counts", () => {
    const html = render(call("edit", { path: "a.js", edits: [{ oldText: "old", newText: "new" }] }), ran("edit", { status: "error", output: "Could not find the exact text in a.js." }));
    expect(html).toContain('class="tool tool-error"');
    expect(text(html)).toContain("The change that was attempted:");
    expect(html).toContain('class="output output-error"');
    expect(text(html)).toContain("Could not find the exact text in a.js.");
    expect(html).not.toContain("tool-stats");
  });

  it("shows only the newest lines of a running command, and how many came before", () => {
    const output = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
    const html = render(call("bash", { command: "npm test" }), ran("bash", { status: "running", output }), "complete", true);
    expect(html).toContain('class="tool tool-running"');
    expect(text(html)).toContain("bash $ npm test running");
    expect(text(html)).toContain("⋯ 18 earlier lines");
    expect(html).toContain("line 30");
    expect(html).not.toContain("line 18\n");
    expect(text(html)).toContain("Show all 30 lines");
  });

  it("shows a command that returned a non-zero exit code as that, not as a failed tool", () => {
    const html = render(call("bash", { command: "make" }), ran("bash", { status: "error", output: "boom\n\nCommand exited with code 2", exitCode: 2 }));
    expect(html).toContain('class="tool tool-exit"');
    expect(html).not.toContain("tool-error");
    expect(html).not.toContain("output-error");
    expect(text(html)).toContain("○ bash $ make exit 2");
    expect(text(html)).not.toContain("failed");
    expect(text(html)).toContain("boom");
    // The status says it; the output does not repeat it.
    expect(text(html)).not.toContain("Command exited with code");
  });

  it("still reports a command that did not run to its end as failed", () => {
    const html = render(call("bash", { command: "sleep 99" }), ran("bash", { status: "error", output: "Command timed out after 30 seconds" }));
    expect(html).toContain('class="tool tool-error"');
    expect(html).toContain('class="output output-error"');
    expect(text(html)).toContain("✕ bash $ sleep 99 failed");
  });

  it("shows a written file as its new contents, without claiming to know what changed", () => {
    const html = render(call("write", { path: "new.md", content: "# Title\n\nbody\n" }), ran("write", { output: "Successfully wrote to new.md" }));
    expect(text(html)).toContain("write new.md 3 lines");
    expect(html).toContain('<span class="ln" role="cell">3</span>');
    expect(html).not.toContain("tool-stats");
  });

  it("while the model is still writing the call, says so", () => {
    const html = render(call("read", undefined, { argsText: '{"path":"/ho', args: undefined }), undefined, "streaming", true);
    expect(html).toContain('class="tool tool-preparing"');
    expect(text(html)).toContain("read 12 characters so far writing the call");
  });

  it("marks a call that never ran, and one cut off mid-run", () => {
    expect(text(render(call("ls", {}), undefined, "aborted"))).toContain("did not run");
    const html = render(call("bash", { command: "sleep 9" }), ran("bash", { status: "interrupted", output: "partial\n" }));
    expect(text(html)).toContain("interrupted");
    expect(html).toContain("partial");
  });

  it("passes Pi's truncation note on, with where the full output is", () => {
    const html = render(call("bash", { command: "yes" }), ran("bash", { output: "y\n", truncation: { totalLines: 9000, outputLines: 2000, fullOutputPath: "/tmp/out.log" } }));
    expect(text(html)).toContain("Pi kept 2000 of 9000 lines. Full output: /tmp/out.log");
    expect(text(html)).toContain("9000 lines");
  });

  it("shows text from the model and from tools as text, never as markup", () => {
    const evil = '<img src=x onerror="alert(1)">';
    const html = render(call("bash", { command: evil }), ran("bash", { status: "error", output: evil }));
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });

  it("draws an unknown tool with its raw arguments", () => {
    const html = render(call("weather", { city: "Oslo" }), ran("weather", { output: "4°C" }));
    expect(text(html)).toContain('weather {"city":"Oslo"} 1 line');
    expect(html).toContain("4°C");
  });

  it("asks for permission with the gate's exact command, not the card's shortened one", () => {
    const command = "npm ci\nnpm test -- --coverage";
    const ask: PermissionRequest = { requestId: "d1", toolCallId: "c1", toolName: "bash", kind: "command", command };
    const html = render(call("bash", { command }), ran("bash", { status: "running" }), "complete", true, ask);
    expect(html).toContain('class="tool tool-asking"');
    expect(text(html)).toContain("needs your permission");
    expect(html).toContain(`<pre class="ask-subject">${command}</pre>`); // both lines, although the header shows one
    expect(html).toContain('<button type="button" class="ask-button ask-once">Allow once<kbd class="ask-key">⌘↵</kbd></button>');
    expect(text(html)).toContain("Deny ⌘D");
    expect(text(html)).toContain("Allow this exact command for the session");
    expect(text(html)).toContain("Deny");
  });

  it("says where a question stands among the step's calls", () => {
    const command = "curl https://example.com/b";
    const ask: PermissionRequest = { requestId: "d2", toolCallId: "c1", toolName: "bash", kind: "command", command };
    const html = renderToStaticMarkup(createElement(ToolCard, { block: call("bash", { command }), run: undefined, messageStatus: "complete", live: true, cwd: CWD, permission: ask, onPermission: () => {}, place: "A new question." }));
    expect(html).toContain('<p class="ask-place">A new question.</p>');
    expect(render(call("bash", { command }), undefined, "complete", true, ask)).not.toContain("ask-place");
  });

  it("marks a question that follows an answered one in the same step", () => {
    const calls = ["a", "b", "c"].map((id) => call("bash", { command: `curl https://example.com/${id}` }, { toolCallId: id }));
    const tools = { a: ran("bash", { toolCallId: "a", status: "running", permission: "project" }) };
    const ask: PermissionRequest = { requestId: "d2", toolCallId: "b", toolName: "bash", kind: "internet", command: "curl https://example.com/b", rules: ["curl"], choices: ["once", "project", "all", "deny"] };
    const html = renderToStaticMarkup(
      createElement(Timeline, {
        items: [{ kind: "assistant", id: "m1", blocks: calls, status: "complete" }],
        tools,
        permissions: [ask],
        cwd: CWD,
        run: null,
        loaded: true,
        onPermission: () => {},
        answering: false,
        onOpenFile: () => {},
        fileIndex: null,
      }),
    );
    expect(text(html)).toContain("A new question: you answered 1 other in this step, and this one is different. 1 more call waits behind it and may ask too.");
  });

  it("asks before an edit with the path and the proposed change", () => {
    const ask: PermissionRequest = { requestId: "d1", toolCallId: "c1", toolName: "edit", kind: "change", path: `${CWD}/a.js` };
    const html = render(call("edit", { path: `${CWD}/a.js`, edits: [{ oldText: "old", newText: "new" }] }), ran("edit", { status: "running" }), "complete", true, ask);
    expect(text(html)).toContain("Pi wants to change this file:");
    expect(html).toContain(`<pre class="ask-subject">${CWD}/a.js</pre>`);
    expect(text(html)).toContain("Proposed change (not applied yet):");
    expect(html).toContain('class="diff-row del"');
    expect(text(html)).toContain("Allow all file changes in this project for the session");
  });

  it("has no buttons once the question is closed, and says who decided", () => {
    const denied = render(call("bash", { command: "rm -rf build" }), ran("bash", { status: "error", output: "The user denied permission for this call.", permission: "denied" }));
    expect(denied).not.toContain("ask-button");
    expect(text(denied)).toContain("denied");
    expect(text(denied)).toContain("You denied this.");

    const standing = render(call("write", { path: "a.md", content: "x\n" }), ran("write", { output: "Successfully wrote", permission: "standing" }));
    expect(text(standing)).toContain("Allowed without asking, under your earlier answer for this session.");

    const blocked = render(call("read", { path: "/etc/hosts" }), ran("read", { status: "error", output: "outside the project", permission: "blocked" }));
    expect(text(blocked)).toContain("Blocked by Pi Desk's rules. You were not asked.");
  });

  it("draws a folder question with the folder, the file, and the yes", () => {
    const html = renderToStaticMarkup(
      createElement(ToolCard, {
        block: { type: "toolCall", toolCallId: "c1", name: "write", argsText: "{}", args: { path: "/w/repo/a.ts" } },
        run: { toolCallId: "c1", name: "write", args: { path: "/w/repo/a.ts" }, status: "running", output: "", clippedChars: 0, images: 0 },
        messageStatus: "complete",
        live: true,
        cwd: "/p",
        permission: { requestId: "q1", toolCallId: "c1", toolName: "write", kind: "folder", path: "/w/repo/a.ts", folder: "/w/repo", choices: ["folder", "deny"] },
        onPermission: () => {},
      } as never),
    );
    expect(html).toContain("change a file outside");
    expect(html).toContain("/w/repo/a.ts");
    expect(html).toContain("Allow folder");
    expect(html).not.toContain("Allow once");
  });
});
