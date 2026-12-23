/**
 * The thread's intent: the ownership rules, the drift nudges, what Pi is told,
 * the tool's report, and the whole path from a `set_intent` call inside a
 * (scripted) Pi to the hub state the panel draws.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runIntentTool } from "../src/pi-extension/intent-tool.ts";
import { contextFileFor } from "../src/pi-extension/prompt-context.ts";
import { AgentHost } from "../src/server/agent-host.ts";
import { BlobStore } from "../src/server/blob-store.ts";
import { ThreadHub } from "../src/server/thread-hub.ts";
import type { HostSpec } from "../src/server/thread-hub.ts";
import { WorkspaceStore } from "../src/server/workspace-store.ts";
import { formatFolderNote, parsePromptNotes } from "../src/shared/folders.ts";
import { CHECK_EVERY, INTENT_STATUS_KEY, answerMessage, applyIntentAction, applyIntentCall, areaOf, decodeIntentCall, encodeIntentCall, formatIntentNote, intentForPage, needsYou, normalizeIntentCall, noteChangedFolder, parseIntent, parseIntentAction, stripIntentNote, asksNow, splitIntent } from "../src/shared/intent.ts";
import type { IntentCall, ThreadIntent } from "../src/shared/intent.ts";
import { parseClientMsg } from "../src/shared/protocol.ts";
import { userMessage } from "./helpers/events.ts";
import { fakeSpawner, until } from "./helpers/fake-child.ts";
import type { FakeChild } from "./helpers/fake-child.ts";

const piIntent = (text: string, turn = 1, extra: Partial<ThreadIntent> = {}): ThreadIntent => ({ text, by: "pi", setTurn: turn, checkedTurn: turn, areas: [], ...extra });
const yourIntent = (text: string, turn = 1, extra: Partial<ThreadIntent> = {}): ThreadIntent => ({ ...piIntent(text, turn, extra), by: "you" });
const call = (change: IntentCall["change"], fields: Omit<IntentCall, "change"> = {}): IntentCall => ({ change, ...fields });

describe("Pi's calls, on Pi's own intent", () => {
  it("sets the first intent, whatever the change says", () => {
    expect(applyIntentCall(undefined, call("set", { intent: "Show the intent", doneWhen: "It updates itself" }), 1)).toEqual({ text: "Show the intent", doneWhen: "It updates itself", by: "pi", setTurn: 1, checkedTurn: 1, areas: [] });
    expect(applyIntentCall(undefined, call("shifted", { intent: "Fix tables" }), 2)).toMatchObject({ text: "Fix tables", setTurn: 2 });
    expect(applyIntentCall(undefined, call("shifted", { intent: "Fix tables" }), 2).changed).toBeUndefined();
  });

  it("only marks the check on \"same\"", () => {
    const after = applyIntentCall(piIntent("A", 1, { areas: ["src"] }), call("same"), 7);
    expect(after).toEqual(piIntent("A", 1, { areas: ["src"], checkedTurn: 7 }));
  });

  it("replaces the words quietly on a refinement, and says so for that message", () => {
    const after = applyIntentCall(piIntent("Show the intent"), call("refined", { intent: "Show the intent in the panel header" }), 3);
    expect(after).toMatchObject({ text: "Show the intent in the panel header", by: "pi", setTurn: 3, refinedTurn: 3 });
    expect(after.changed).toBeUndefined();
    expect(needsYou(after)).toBeNull();
  });

  it("replaces the words on a shift, keeping what they were and why, for Keep new / Undo", () => {
    const after = applyIntentCall(piIntent("Show the intent", 1, { doneWhen: "It updates", areas: ["src/client", "src/server"] }), call("shifted", { intent: "Fix tables in the preview", reason: "Last turns only touched MarkdownPreview.tsx" }), 9);
    expect(after).toMatchObject({ text: "Fix tables in the preview", setTurn: 9, areas: [], changed: { from: "Show the intent", fromDoneWhen: "It updates", reason: "Last turns only touched MarkdownPreview.tsx", turn: 9 } });
    expect(after.doneWhen).toBeUndefined();
    expect(needsYou(after)).toBe("changed");
    // A second shift before you chose: Undo still goes back to the first words.
    const again = applyIntentCall(after, call("shifted", { intent: "Rewrite the preview" }), 10);
    expect(again.changed?.from).toBe("Show the intent");
  });

  it("does nothing when the words did not change", () => {
    const current = piIntent("Same words");
    expect(applyIntentCall(current, call("shifted", { intent: "Same words" }), 4)).toEqual({ ...current, checkedTurn: 4 });
  });
});

describe("Pi's calls, on your intent", () => {
  it("never rewrites your words: a refinement is dropped", () => {
    const mine = yourIntent("My words");
    expect(applyIntentCall(mine, call("refined", { intent: "Better words" }), 2)).toEqual({ ...mine, checkedTurn: 2 });
  });

  it("puts a shift to you as a suggestion under your words", () => {
    const after = applyIntentCall(yourIntent("My words"), call("shifted", { intent: "Fix tables", reason: "3 turns on tables" }), 5);
    expect(after).toMatchObject({ text: "My words", by: "you", suggestion: { text: "Fix tables", reason: "3 turns on tables", turn: 5 } });
    expect(needsYou(after)).toBe("suggestion");
  });

  it("holds a suggestion off after Keep mine, until six messages pass or the work moves to a new folder", () => {
    const kept = applyIntentAction(applyIntentCall(yourIntent("Mine"), call("shifted", { intent: "Detour" }), 4), { action: "keep-mine" }, 4);
    expect(kept).toMatchObject({ keptTurn: 4 });
    expect(kept.suggestion).toBeUndefined();
    expect(applyIntentCall(kept, call("shifted", { intent: "Detour" }), 5).suggestion).toBeUndefined();
    expect(applyIntentCall(kept, call("shifted", { intent: "Detour" }), 4 + CHECK_EVERY).suggestion?.text).toBe("Detour");
    const moved = { ...kept, newArea: "docs" };
    expect(applyIntentCall(moved, call("shifted", { intent: "Detour" }), 5).suggestion?.text).toBe("Detour");
  });
});

describe("questions", () => {
  it("records the question with Pi's best guess as the first intent", () => {
    const after = applyIntentCall(undefined, call("unclear", { intent: "Best guess", question: "Sidebar too?", options: ["Only this panel", "Sidebar too"] }), 1);
    expect(after).toMatchObject({ text: "Best guess", question: { text: "Sidebar too?", options: ["Only this panel", "Sidebar too"], turn: 1 } });
    expect(needsYou(after)).toBe("question");
  });

  it("keeps one question at a time, and drops it once Pi looked again after another message", () => {
    let intent = applyIntentCall(piIntent("A"), call("unclear", { question: "First?" }), 2);
    intent = applyIntentCall(intent, call("unclear", { question: "Second?" }), 2);
    expect(intent.question?.text).toBe("Second?");
    expect(applyIntentCall(intent, call("same"), 2).question?.text).toBe("Second?"); // same turn: still open
    expect(applyIntentCall(intent, call("same"), 3).question).toBeUndefined();
  });

  it("is closed by your answer, which goes to Pi with the question", () => {
    const intent = applyIntentCall(piIntent("A"), call("unclear", { question: "Which?" }), 2);
    expect(applyIntentAction(intent, { action: "answer", answer: "This one" }, 2).question).toBeUndefined();
    expect(answerMessage("Which?", "This one")).toBe('About your question "Which?": This one');
  });
});

describe("your actions in the panel", () => {
  const shifted = applyIntentCall(piIntent("Original", 1, { doneWhen: "Done" }), call("shifted", { intent: "Detour" }), 6);

  it("edit makes the words yours", () => {
    expect(applyIntentAction(shifted, { action: "edit", text: "  My   own words ", doneWhen: "" }, 7)).toMatchObject({ text: "My own words", by: "you", setTurn: 7 });
    expect(applyIntentAction(shifted, { action: "edit", text: "Mine" }, 7).changed).toBeUndefined();
    expect(() => applyIntentAction(shifted, { action: "edit", text: "   " }, 7)).toThrow("needs a sentence");
  });

  it("keep settles Pi's change; undo goes back, and the words are then yours", () => {
    expect(applyIntentAction(shifted, { action: "keep" }, 7)).toMatchObject({ text: "Detour", by: "pi" });
    expect(applyIntentAction(shifted, { action: "keep" }, 7).changed).toBeUndefined();
    const undone = applyIntentAction(shifted, { action: "undo" }, 7);
    expect(undone).toMatchObject({ text: "Original", doneWhen: "Done", by: "you", keptTurn: 7 });
    expect(undone.changed).toBeUndefined();
  });

  it("accept takes Pi's wording, still as yours", () => {
    const suggested = applyIntentCall(yourIntent("Mine"), call("shifted", { intent: "Pi's wording" }), 3);
    expect(applyIntentAction(suggested, { action: "accept" }, 3)).toMatchObject({ text: "Pi's wording", by: "you" });
    expect(applyIntentAction(suggested, { action: "accept" }, 3).suggestion).toBeUndefined();
  });

  it("split puts this thread back to what it was for", () => {
    expect(applyIntentAction(shifted, { action: "split" }, 7)).toMatchObject({ text: "Original", by: "you" });
  });
});

describe("the drift nudges", () => {
  it("counts a changed file under its first two folders", () => {
    expect(areaOf("/p/src/client/view/App.tsx", "/p")).toBe("src/client");
    expect(areaOf("/p/README.md", "/p")).toBe(".");
    expect(areaOf("/elsewhere/a/b/c/d/e.ts", "/p")).toBe("/elsewhere/a/b/c");
  });

  it("takes the first two folders as where the work is, and asks about a third", () => {
    let intent: ThreadIntent | undefined = piIntent("A");
    intent = noteChangedFolder(intent, "src/client");
    intent = noteChangedFolder(intent, "src/server");
    intent = noteChangedFolder(intent, "src/client");
    expect(intent?.newArea).toBeUndefined();
    intent = noteChangedFolder(intent, "docs");
    expect(intent).toMatchObject({ newArea: "docs", areas: ["src/client", "src/server", "docs"] });
    // Pi's next call, whatever it says, has looked.
    expect(applyIntentCall(intent, call("same"), 3).newArea).toBeUndefined();
    expect(noteChangedFolder(undefined, "docs")).toBeUndefined();
  });

  it("tells Pi the intent with every prompt, and asks it to check after six messages or a new folder", () => {
    expect(formatIntentNote(undefined, 1)).toContain('call set_intent with change "set"');
    const intent = piIntent("Show the intent", 1, { doneWhen: "It updates" });
    const note = formatIntentNote(intent, 2);
    expect(note).toContain('set by you: "Show the intent". Done when: "It updates".');
    expect(note).not.toContain("check whether");
    expect(formatIntentNote(intent, 1 + CHECK_EVERY)).toContain(`last checked ${CHECK_EVERY} messages ago`);
    expect(formatIntentNote({ ...intent, newArea: "docs" }, 2)).toContain('changed in "docs"');
    expect(formatIntentNote(yourIntent("Mine"), 2)).toContain("written by the user");
    expect(formatIntentNote({ ...intent, question: { text: "Which?", options: [], turn: 1 } }, 2)).toContain('You asked the user: "Which?"');
  });

  it("is not drawn on the prompt it came with", () => {
    const note = [formatFolderNote(["/lib"], ""), formatIntentNote(piIntent("A"), 2)].join("\n\n");
    expect(parsePromptNotes(`${note}\n\nWhat next?`)).toEqual({ folders: ["/lib"], memory: null, message: "What next?" });
    expect(stripIntentNote(`${formatIntentNote(undefined, 1)}\n\nHello`)).toBe("Hello");
    expect(stripIntentNote("[Intent of this thread without an end")).toBe("[Intent of this thread without an end");
  });
});

describe("the wire and the store", () => {
  it("checks what Pi says before it counts", () => {
    expect(normalizeIntentCall({ change: "set" })).toBeNull();
    expect(normalizeIntentCall({ change: "unclear" })).toBeNull();
    expect(normalizeIntentCall({ change: "maybe", intent: "x" })).toBeNull();
    expect(normalizeIntentCall({ change: "unclear", question: " Which? ", options: ["a", "a", "b", "c", "d", ""] })).toEqual({ change: "unclear", question: "Which?", options: ["a", "b", "c"] });
    expect(normalizeIntentCall({ change: "set", intent: "x".repeat(500), done_when: "soon" })?.intent).toHaveLength(200);
    expect(normalizeIntentCall({ change: "set", intent: "x", done_when: "soon" })?.doneWhen).toBe("soon");
  });

  it("round-trips a call through the status channel, and refuses anything else", () => {
    const sent = call("shifted", { intent: "New", reason: "why" });
    expect(decodeIntentCall(encodeIntentCall(sent, "tc1"))).toEqual(sent);
    expect(decodeIntentCall("intent/1:{bad json")).toBeNull();
    expect(decodeIntentCall("ready/1")).toBeNull();
  });

  it("reads a stored intent back, and treats a damaged owner as yours", () => {
    const full = applyIntentCall(yourIntent("Mine", 1, { areas: ["src"] }), call("shifted", { intent: "Detour", reason: "r" }), 4);
    expect(parseIntent(JSON.parse(JSON.stringify(full)))).toEqual(full);
    expect(parseIntent({ ...piIntent("A"), by: "someone" })?.by).toBe("you");
    expect(parseIntent({ text: "A" })).toBeNull();
    expect(parseIntent("A")).toBeNull();
    expect(intentForPage({ ...piIntent("A", 1, { areas: ["src"] }), newArea: "x" })).toEqual({ text: "A", by: "pi", setTurn: 1, checkedTurn: 1 });
  });

  it("accepts the panel's actions from a page, and nothing else", () => {
    expect(parseIntentAction({ action: "keep" })).toEqual({ action: "keep" });
    expect(parseIntentAction({ action: "answer", answer: "" })).toBeNull();
    expect(parseIntentAction({ action: "edit" })).toBeNull();
    expect(parseIntentAction({ action: "delete" })).toBeNull();
    expect(parseClientMsg(JSON.stringify({ kind: "intent_action", reqId: "r1", threadId: "t1", intent: { action: "undo" } }))).toEqual({ kind: "intent_action", reqId: "r1", threadId: "t1", intent: { action: "undo" } });
  });

  it("the tool reports a checked call, and nothing when outside Pi Desk or when the call says nothing", () => {
    const reports: Array<[string, string | undefined]> = [];
    const ctx = { mode: "rpc", ui: { setStatus: (key: string, text: string | undefined) => void reports.push([key, text]) } };
    expect(runIntentTool("tc1", { change: "set", title: "Intent in panel", intent: "Show the intent" }, ctx)).toMatch(/^Recorded/);
    expect(reports).toHaveLength(1);
    expect(reports[0]?.[0]).toBe(INTENT_STATUS_KEY);
    expect(decodeIntentCall(reports[0]?.[1])).toEqual({ change: "set", title: "Intent in panel", intent: "Show the intent" });
    expect(runIntentTool("tc2", { change: "set" }, ctx)).toMatch(/^Nothing was recorded/);
    expect(runIntentTool("tc3", { change: "same" }, { ...ctx, mode: "tui" })).toMatch(/only in Pi Desk/);
    expect(reports).toHaveLength(1);
  });

  it("keeps an intent to 12 words: Pi is asked to try again, your edit is refused, and the wire cuts the rest", () => {
    const reports: Array<[string, string | undefined]> = [];
    const ctx = { mode: "rpc", ui: { setStatus: (key: string, text: string | undefined) => void reports.push([key, text]) } };
    const twelve = "one two three four five six seven eight nine ten eleven twelve";
    const thirteen = `${twelve} thirteen`;
    expect(runIntentTool("tc1", { change: "set", intent: thirteen }, ctx)).toMatch(/13 words.*12 words or fewer/);
    expect(reports).toHaveLength(0);
    expect(runIntentTool("tc2", { change: "set", title: "Counting", intent: twelve }, ctx)).toMatch(/^Recorded/);
    expect(reports).toHaveLength(1);
    expect(normalizeIntentCall({ change: "set", intent: thirteen })?.intent).toBe(`${twelve}…`);
    expect(() => applyIntentAction(undefined, { action: "edit", text: thirteen }, 1)).toThrow(/12 words/);
    expect(applyIntentAction(undefined, { action: "edit", text: twelve }, 1).text).toBe(twelve);
  });

  it("asks Pi for a short title, and says everything that is wrong at once", () => {
    const reports: unknown[] = [];
    const ctx = { mode: "rpc", ui: { setStatus: (_key: string, text: string | undefined) => void reports.push(text) } };
    expect(runIntentTool("a", { change: "set", intent: "Show the intent" }, ctx)).toMatch(/needs a title/);
    expect(runIntentTool("b", { change: "shifted", title: "  ", intent: "Show the intent" }, ctx)).toMatch(/needs a title/);
    expect(runIntentTool("c", { change: "set", title: "one two three four five six", intent: "a b c d e f g h i j k l m" }, ctx)).toMatch(/13 words.*title is longer than 5 words/);
    expect(reports).toHaveLength(0);
    // A refinement keeps the title it has, so it needs none.
    expect(runIntentTool("d", { change: "refined", intent: "Show the intent" }, ctx)).toMatch(/^Recorded/);
  });
});

describe("the short title", () => {
  const first = applyIntentCall(undefined, call("set", { title: "Book pictures", intent: "Put the pictures in" }), 1);
  const moved = applyIntentCall(first, call("shifted", { title: "Daily pictures", intent: "Illustrate every new book" }), 4);

  it("comes with the words, and goes back with them", () => {
    expect(first.title).toBe("Book pictures");
    expect(moved).toMatchObject({ title: "Daily pictures", changed: { fromTitle: "Book pictures" } });
    expect(applyIntentAction(moved, { action: "keep" }, 4).title).toBe("Daily pictures");
    expect(applyIntentAction(moved, { action: "undo" }, 4)).toMatchObject({ text: "Put the pictures in", title: "Book pictures" });
    expect(applyIntentCall(first, call("refined", { intent: "Put three pictures in" }), 2).title).toBe("Book pictures");
    // The old goal's title must not name a new goal that came without one.
    expect(applyIntentCall(first, call("shifted", { intent: "Something else" }), 2).title).toBeUndefined();
  });

  it("comes with a suggestion only when you take it, and not with words you write", () => {
    const suggested = applyIntentCall(yourIntent("Mine"), call("shifted", { title: "Model router", intent: "Pick a model per message" }), 3);
    expect(suggested.title).toBeUndefined();
    expect(splitIntent(suggested)).toMatchObject({ title: "Model router", by: "pi" });
    expect(applyIntentAction(suggested, { action: "accept" }, 3).title).toBe("Model router");
    expect(applyIntentAction(first, { action: "edit", text: "My words" }, 2).title).toBeUndefined();
  });

  it("is stored whole, also when it is the long first line of an older thread", () => {
    const long = "i like this idea of having images in the books can i have an option to do it";
    const stored = applyIntentCall({ ...first, title: long }, call("shifted", { title: "Daily pictures", intent: "Illustrate every new book" }), 4);
    expect(parseIntent(JSON.parse(JSON.stringify(stored)))).toEqual(stored);
  });

  it("asks until your next message", () => {
    expect(asksNow(moved, 4)).toBe(true);
    expect(asksNow(moved, 5)).toBe(false);
    expect(asksNow(applyIntentAction(moved, { action: "keep" }, 4), 4)).toBe(false);
    expect(asksNow(first, 1)).toBe(false);
  });
});

// ---- the whole path, with a scripted Pi --------------------------------------------------

let base: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "pi-desk-intent-")));
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function rig() {
  const specs: HostSpec[] = [];
  const prompts: string[] = [];
  const spawner = fakeSpawner((child, index) => {
    child.onCommand = (c) => {
      if (c.type === "get_state") {
        child.announceGate();
        const sessionFile = join(base, "sessions", `s${index}.jsonl`);
        mkdirSync(join(base, "sessions"), { recursive: true });
        writeFileSync(sessionFile, "");
        child.ok(c, { sessionId: `s${index}`, sessionFile, thinkingLevel: "off", isStreaming: false, model: { id: "m", name: "Model", provider: "p", contextWindow: 200000 } });
      } else if (c.type === "get_messages") child.ok(c, { messages: [] });
      else if (c.type === "prompt") {
        prompts.push(String(c["message"]));
        child.ok(c, { disposition: "started" });
        child.emitRecord({ type: "agent_start" });
        child.emitRecord({ type: "message_start", message: userMessage(String(c["message"])) });
        child.emitRecord({ type: "message_end", message: userMessage(String(c["message"])) });
      } else child.ok(c);
    };
  });
  const blobs = new BlobStore();
  const hub = new ThreadHub({
    store: new WorkspaceStore(join(base, "state", "workspaces.json")),
    kbRoot: join(base, "kb"),
    stateDir: join(base, "state"),
    conversationsDir: join(base, "conversations"),
    foldersDir: join(base, "private"),
    folderDialog: false,
    graceAfterLeavingMs: 0,
    listSessions: async () => [],
    forkSession: async (file) => {
      const copy = file.replace(/\.jsonl$/, "-branch.jsonl");
      writeFileSync(copy, readFileSync(file));
      return copy;
    },
    makeHost: (spec) => {
      specs.push(spec);
      return new AgentHost({
        projectDir: spec.projectDir,
        blobs,
        noFolder: spec.noFolder,
        foldersFile: spec.foldersFile,
        folderStore: spec.folderStore,
        readOnlyFolders: spec.readOnlyFolders,
        onFolders: spec.onFolders,
        memory: spec.memory,
        intentNote: spec.intentNote,
        onIntent: spec.onIntent,
        spawn: spawner.spawn,
        startupTimeoutMs: 500,
        gateTimeoutMs: 200,
        shutdownGraceMs: 20,
        launch: () => ({ command: "pi", args: [], env: {} }),
      });
    },
  });
  return { hub, specs, prompts, children: spawner.children };
}

const report = (child: FakeChild, sent: IntentCall, id = "tc") => child.emitRecord({ type: "extension_ui_request", id: `ui-${id}`, method: "setStatus", statusKey: INTENT_STATUS_KEY, statusText: encodeIntentCall(sent, id) });
const settle = (child: FakeChild) => child.emitRecord({ type: "agent_settled", aborted: false });

describe("the hub keeps the intent", () => {
  it("tells Pi with each prompt, applies its calls, takes your actions, and keeps it across a restart", async () => {
    const r = rig();
    const project = join(base, "app");
    mkdirSync(project, { recursive: true });
    const id = await r.hub.init({ projectDir: project, noFolder: false, fresh: true });
    const host = r.hub.enter(id);
    await until(() => host.getState().agent.phase === "ready");
    const thread = () => r.hub.state().threads.find((t) => t.id === id)!;
    const note = () => (JSON.parse(readFileSync(contextFileFor(r.specs[0]!.foldersFile), "utf8")) as { text: string }).text;

    // The first prompt: Pi is told there is no intent yet, and sets one.
    await host.send("Show the chat's intent in the artifacts panel");
    expect(note()).toContain("Intent of this thread: none yet");
    const child = r.children[0]!;
    report(child, call("set", { intent: "Show the chat's intent in the artifacts panel", doneWhen: "It updates itself" }), "t1");
    await until(() => thread().intent !== undefined);
    expect(thread().intent).toEqual({ text: "Show the chat's intent in the artifacts panel", doneWhen: "It updates itself", by: "pi", setTurn: 1, checkedTurn: 1 });
    settle(child);
    await until(() => host.getState().run.phase === "idle");

    // Pi changes a file in three folders: the third asks it to check, with the next prompt.
    for (const [i, path] of [`${project}/src/client/a.ts`, `${project}/src/server/b.ts`, `${project}/docs/c.md`].entries()) {
      child.emitRecord({ type: "tool_execution_start", toolCallId: `w${i}`, toolName: "write", args: { path, content: "" } });
    }
    await host.send("And the docs?");
    expect(note()).toContain('files were changed in "docs"');
    // It shifts; you undo, which makes the words yours.
    report(child, call("shifted", { intent: "Write the docs", reason: "The last turn was about docs" }), "t2");
    await until(() => thread().intent?.changed !== undefined);
    expect(thread().intent).toMatchObject({ text: "Write the docs", changed: { from: "Show the chat's intent in the artifacts panel", turn: 2 } });
    await r.hub.intentAction(id, { action: "undo" });
    expect(thread().intent).toMatchObject({ text: "Show the chat's intent in the artifacts panel", by: "you" });
    settle(child);
    await until(() => host.getState().run.phase === "idle");

    // Now a shift is only a suggestion; a question gets an answer, which goes to Pi as a message.
    await host.send("Next");
    expect(note()).toContain("written by the user");
    report(child, call("unclear", { question: "Sidebar too?", options: ["Only this panel", "Sidebar too"] }), "t3");
    await until(() => thread().intent?.question !== undefined);
    settle(child);
    await until(() => host.getState().run.phase === "idle");
    await r.hub.intentAction(id, { action: "answer", answer: "Only this panel" });
    expect(r.prompts.at(-1)).toBe('About your question "Sidebar too?": Only this panel');
    expect(thread().intent?.question).toBeUndefined();

    // Stored: a new hub on the same file reads it back.
    await r.hub.stop();
    const again = rig();
    await again.hub.init({ projectDir: project, noFolder: false, fresh: false });
    expect(again.hub.state().threads.find((t) => t.id === id)?.intent).toMatchObject({ text: "Show the chat's intent in the artifacts panel", by: "you" });
    await again.hub.stop();
  });

  it("names the thread with Pi's title, there and back, until you name it", async () => {
    const r = rig();
    const project = join(base, "app");
    mkdirSync(project, { recursive: true });
    const id = await r.hub.init({ projectDir: project, noFolder: false, fresh: true });
    const host = r.hub.enter(id);
    await until(() => host.getState().agent.phase === "ready");
    const thread = () => r.hub.state().threads.find((t) => t.id === id)!;
    await host.send("i like the pictures can you put them in the real copy");
    const child = r.children[0]!;
    // An intent from before there were titles: undoing what comes next must bring back the thread's own title.
    report(child, call("set", { intent: "Put the pictures in" }), "a");
    await until(() => thread().intent !== undefined);
    const before = thread().title;
    expect(before).toContain("i like the pictures");
    report(child, call("shifted", { title: "Daily book pictures", intent: "Illustrate every new book" }), "b");
    await until(() => thread().title === "Daily book pictures");
    expect(thread().intentAsks).toBe(true);
    await r.hub.intentAction(id, { action: "undo" });
    expect(thread().title).toBe(before);
    expect(thread().intentAsks).toBeUndefined();
    // It is yours now: a shift is a suggestion, and the title waits for your yes.
    settle(child);
    await until(() => host.getState().run.phase === "idle");
    await host.send("and every new book");
    report(child, call("shifted", { title: "Daily book pictures", intent: "Illustrate every new book" }), "c");
    // Undo held suggestions off; past that, it is put to you.
    expect(thread().title).toBe(before);
    r.hub.renameThread(id, "Pictures");
    report(child, call("shifted", { title: "Something else", intent: "Do something else" }), "d");
    await new Promise((done) => setTimeout(done, 20));
    expect(thread().title).toBe("Pictures");
    await r.hub.stop();
  });

  it("a name you gave stays when Pi's goal moves, and a choice is no longer asked after your next message", async () => {
    const r = rig();
    const project = join(base, "app");
    mkdirSync(project, { recursive: true });
    const id = await r.hub.init({ projectDir: project, noFolder: false, fresh: true });
    const host = r.hub.enter(id);
    await until(() => host.getState().agent.phase === "ready");
    const thread = () => r.hub.state().threads.find((t) => t.id === id)!;
    await host.send("Build it");
    const child = r.children[0]!;
    r.hub.renameThread(id, "Mine");
    report(child, call("set", { title: "Panel", intent: "Build the panel" }), "a");
    report(child, call("shifted", { title: "Tables", intent: "Fix the tables" }), "b");
    await until(() => thread().intent?.changed !== undefined);
    expect(thread()).toMatchObject({ title: "Mine", intentAsks: true, intent: { title: "Tables" } });
    settle(child);
    await until(() => host.getState().run.phase === "idle");
    await host.send("go on");
    await until(() => thread().intentAsks === undefined);
    expect(thread().intent?.changed).toBeDefined(); // the choices stay in the panel
    await r.hub.stop();
  });

  it("splits a detour into a branch of its own, and puts this thread back", async () => {
    const r = rig();
    const project = join(base, "app");
    mkdirSync(project, { recursive: true });
    const id = await r.hub.init({ projectDir: project, noFolder: false, fresh: true });
    const host = r.hub.enter(id);
    await until(() => host.getState().agent.phase === "ready");
    await host.send("Build it");
    const child = r.children[0]!;
    report(child, call("set", { intent: "Build the panel" }), "a");
    report(child, call("shifted", { title: "Preview tables", intent: "Fix the preview tables" }), "b");
    await until(() => r.hub.state().threads.find((t) => t.id === id)?.intent?.changed !== undefined);
    settle(child);
    await until(() => host.getState().run.phase === "idle");
    await expect(r.hub.intentAction("nope", { action: "keep" })).rejects.toThrow();
    const branch = await r.hub.intentAction(id, { action: "split" });
    expect(branch).toBeDefined();
    const threads = r.hub.state().threads;
    expect(threads.find((t) => t.id === branch)).toMatchObject({ title: "Preview tables", parentId: id, intent: { text: "Fix the preview tables", by: "pi" } });
    expect(threads.find((t) => t.id === id)?.intent).toMatchObject({ text: "Build the panel", by: "you" });
    await r.hub.stop();
  });
});
