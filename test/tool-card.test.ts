import { describe, expect, it } from "vitest";
import type { ToolRun } from "../src/shared/state/app-state.ts";
import { displayPath, excerpt, formatDuration, permissionPrompt, permissionRemark, questionPlace, resultNote, shellExit, statusText, summarizeCall, toolPhase } from "../src/client/view-model/tool-card.ts";

const CWD = "/home/me/proj";
const run = (extra: Partial<ToolRun> = {}): ToolRun => ({ toolCallId: "c1", name: "bash", status: "done", output: "", clippedChars: 0, images: 0, ...extra });

describe("toolPhase", () => {
  it("follows the run once Pi has started the tool", () => {
    expect(toolPhase(run({ status: "running" }), "complete", true)).toBe("running");
    expect(toolPhase(run({ status: "error" }), "complete", false)).toBe("error");
  });

  it("before that, tells apart a call being written, one waiting to start, and one that never ran", () => {
    expect(toolPhase(undefined, "streaming", true)).toBe("preparing");
    expect(toolPhase(undefined, "complete", true)).toBe("queued");
    expect(toolPhase(undefined, "complete", false)).toBe("skipped"); // an old message, or the run is over
    expect(toolPhase(undefined, "aborted", true)).toBe("skipped");
  });
});

describe("summarizeCall", () => {
  it("read: path relative to the project, and the line range when one was asked for", () => {
    expect(summarizeCall("read", { path: `${CWD}/src/a.ts`, offset: null, limit: null }, CWD)).toEqual({ kind: "read", target: "src/a.ts", note: "" });
    expect(summarizeCall("read", { path: "a.ts", offset: 10, limit: 20 }, CWD).note).toBe("lines 10–29");
    expect(summarizeCall("read", { path: "a.ts", offset: 10 }, CWD).note).toBe("from line 10");
    expect(summarizeCall("read", { path: "a.ts", limit: 1 }, CWD).note).toBe("first 1 line");
  });

  it("ls, find and grep", () => {
    expect(summarizeCall("ls", { path: CWD }, CWD)).toMatchObject({ kind: "list", target: "." });
    expect(summarizeCall("ls", {}, CWD)).toMatchObject({ target: "." });
    expect(summarizeCall("find", { pattern: "*.ts", path: `${CWD}/src` }, CWD)).toEqual({ kind: "search", target: "*.ts", note: "in src" });
    expect(summarizeCall("grep", { pattern: "TODO", path: `${CWD}/src`, glob: "*.ts" }, CWD)).toEqual({ kind: "search", target: '"TODO"', note: "in src, files *.ts" });
  });

  it("bash: the first line of the command, and how many more there are", () => {
    expect(summarizeCall("bash", { command: "npm test" }, CWD)).toEqual({ kind: "shell", target: "npm test", note: "" });
    expect(summarizeCall("bash", { command: "set -e\nnpm ci\nnpm test\n" }, CWD)).toEqual({ kind: "shell", target: "set -e", note: "+2 more lines" });
  });

  it("edit and write", () => {
    expect(summarizeCall("edit", { path: "a.ts", edits: [{}, {}] }, CWD)).toEqual({ kind: "edit", target: "a.ts", note: "2 changes" });
    expect(summarizeCall("edit", { path: "a.ts", edits: [{}] }, CWD).note).toBe("");
    expect(summarizeCall("write", { path: "a.ts", content: "x\ny\n" }, CWD)).toEqual({ kind: "write", target: "a.ts", note: "2 lines" });
  });

  it("a tool it does not know: its arguments as compact JSON, cut to a sensible length", () => {
    expect(summarizeCall("weather", { city: "Oslo" }, CWD)).toEqual({ kind: "other", target: '{"city":"Oslo"}', note: "" });
    expect(summarizeCall("weather", { blob: "x".repeat(500) }, CWD).target).toHaveLength(121);
    expect(summarizeCall("weather", undefined, CWD).target).toBe("");
  });

  it("does not trust the shape of arguments, which the model wrote", () => {
    for (const args of [undefined, null, "str", 7, [], { path: 5, pattern: {}, command: null, edits: "x", content: 9 }]) {
      for (const name of ["read", "ls", "find", "grep", "bash", "edit", "write"]) {
        expect(() => summarizeCall(name, args, CWD)).not.toThrow();
      }
    }
  });
});

describe("displayPath", () => {
  it("shortens only paths inside the project", () => {
    expect(displayPath(`${CWD}/a/b.ts`, CWD)).toBe("a/b.ts");
    expect(displayPath(CWD, CWD)).toBe(".");
    expect(displayPath("/home/me/project-two/a.ts", CWD)).toBe("/home/me/project-two/a.ts"); // shares a prefix, is not inside
    expect(displayPath("/etc/hosts", CWD)).toBe("/etc/hosts");
    expect(displayPath("rel/a.ts", CWD)).toBe("rel/a.ts");
    expect(displayPath("/a", "")).toBe("/a");
  });
});

describe("resultNote and statusText", () => {
  it("counts the lines of a result, preferring Pi's own total when it cut the output", () => {
    expect(resultNote(run({ output: "a\nb\n" }), "shell")).toBe("2 lines");
    expect(resultNote(run({ output: "a\n", truncation: { totalLines: 5000, outputLines: 2000 } }), "shell")).toBe("5000 lines");
    expect(resultNote(run({ output: "" }), "list")).toBe("");
  });

  it("does not count the lines of a mere confirmation", () => {
    expect(resultNote(run({ name: "write", output: "Successfully wrote to a.txt" }), "write")).toBe("");
    expect(resultNote(run({ name: "edit", output: "Successfully replaced 1 block(s)", patch: "@@" }), "edit")).toBe("");
  });

  it("mentions a non-zero exit code, images, and time once it is worth noticing", () => {
    expect(resultNote(run({ status: "error", output: "boom", exitCode: 3, durationMs: 20 }), "shell")).toBe("exit 3");
    expect(resultNote(run({ output: "x", exitCode: 0, durationMs: 3452 }), "shell")).toBe("1 line · 3.5 s");
    expect(resultNote(run({ images: 2 }), "read")).toBe("2 images");
    expect(resultNote(run({ status: "running", output: "x" }), "shell")).toBe("");
  });

  it("words the status for every phase", () => {
    expect(statusText("running", run({ status: "running" }), "shell")).toBe("running");
    expect(statusText("done", run({ output: "a\n" }), "list")).toBe("1 line");
    expect(statusText("error", run({ status: "error", exitCode: 3 }), "shell")).toBe("exit 3");
    expect(statusText("error", run({ status: "error", output: "Command timed out after 30 seconds" }), "shell")).toBe("failed");
    expect(statusText("error", run({ status: "error" }), "edit")).toBe("failed");
    expect(statusText("skipped", undefined, "read")).toBe("did not run");
    expect(statusText("preparing", undefined, "read")).toBe("writing the call");
  });

  it("formats durations", () => {
    expect(formatDuration(12)).toBe("12 ms");
    expect(formatDuration(1500)).toBe("1.5 s");
    expect(formatDuration(42_000)).toBe("42 s");
    expect(formatDuration(125_000)).toBe("2 min 5 s");
  });
});

describe("a command that returned a non-zero exit code", () => {
  const exited = (output: string, extra: Partial<ToolRun> = {}) => run({ status: "error", output, ...extra });

  it("is shown as its exit code, with Pi's closing line taken out of the output", () => {
    const listing = exited("/home/me/.pi/agent\n\n\nCommand exited with code 1");
    expect(shellExit(listing, "shell")).toEqual({ code: 1, output: "/home/me/.pi/agent" });
    expect(statusText("error", listing, "shell")).toBe("exit 1");
    expect(shellExit(exited("Command exited with code 2"), "shell")).toEqual({ code: 2, output: "" });
    expect(statusText("error", exited("x\n\nCommand exited with code 2", { durationMs: 4200 }), "shell")).toBe("exit 2 · 4.2 s");
  });

  it("keeps what Pi Desk added after the closing line", () => {
    const hint = "[Pi Desk] This command ran with internet access switched off.";
    expect(shellExit(exited(`curl: (6) Could not resolve host\n\nCommand exited with code 6${hint}`), "shell")).toEqual({ code: 6, output: `curl: (6) Could not resolve host\n\n${hint}` });
  });

  it("is not a command that did not run to its end, or another tool", () => {
    expect(shellExit(exited("Command timed out after 30 seconds. The shell exited with code 143 after 31 seconds"), "shell")).toBeNull();
    expect(shellExit(exited("partial\n\nCommand aborted"), "shell")).toBeNull();
    expect(shellExit(exited("x\n\nCommand exited with code 1", { permission: "denied" }), "shell")).toBeNull();
    expect(shellExit(exited("x\n\nCommand exited with code 1", { permission: "blocked" }), "shell")).toBeNull();
    expect(shellExit(exited("Command exited with code 1"), "read")).toBeNull();
    expect(shellExit(run({ output: "Command exited with code 1" }), "shell")).toBeNull();
    // Printed by the command itself, in the middle of its output: not Pi's closing line.
    expect(shellExit(exited("Command exited with code 9\nmore"), "shell")).toBeNull();
    expect(shellExit(undefined, "shell")).toBeNull();
  });

  it("takes the code Pi sent separately when the closing line was cut off", () => {
    expect(shellExit(exited("a very long output", { exitCode: 3, clippedChars: 10 }), "shell")).toEqual({ code: 3, output: "a very long output" });
  });
});

describe("excerpt", () => {
  const text = "1\n2\n3\n4\n5\n";
  it("shows everything when it fits", () => {
    expect(excerpt(text, 5, "head")).toEqual({ lines: ["1", "2", "3", "4", "5"], hidden: 0, keep: "head" });
  });
  it("keeps the head of a result and the tail of a command's output", () => {
    expect(excerpt(text, 2, "head")).toEqual({ lines: ["1", "2"], hidden: 3, keep: "head" });
    expect(excerpt(text, 2, "tail")).toEqual({ lines: ["4", "5"], hidden: 3, keep: "tail" });
  });
  it("can hide a result completely", () => {
    expect(excerpt(text, 0, "head")).toEqual({ lines: [], hidden: 5, keep: "head" });
  });
});

describe("permission wording", () => {
  it("a call with an open question is 'asking' until it has a result", () => {
    expect(toolPhase(run({ status: "running" }), "complete", true, true)).toBe("asking");
    expect(toolPhase(undefined, "complete", true, true)).toBe("asking");
    expect(toolPhase(run({ status: "error" }), "complete", true, true)).toBe("error"); // already decided
    expect(toolPhase(run({ status: "running" }), "complete", true, false)).toBe("running");
  });

  it("asks about a command with the whole command, and says exactly what each answer grants", () => {
    const prompt = permissionPrompt({ requestId: "d1", toolCallId: "c1", toolName: "bash", kind: "command", command: "npm ci\nnpm test" });
    expect(prompt.question).toBe("Pi wants to run this command:");
    expect(prompt.subject).toBe("npm ci\nnpm test");
    expect(prompt.choices).toEqual([
      { choice: "once", label: "Allow once" },
      { choice: "session", label: "Allow this exact command for the session" },
      { choice: "deny", label: "Deny" },
    ]);
  });

  it("asks about a file change with the absolute path", () => {
    const edit = permissionPrompt({ requestId: "d1", toolCallId: "c1", toolName: "edit", kind: "change", path: "/p/src/a.ts" });
    expect(edit).toMatchObject({ question: "Pi wants to change this file:", subject: "/p/src/a.ts" });
    expect(edit.choices[1]).toEqual({ choice: "session", label: "Allow all file changes in this project for the session" });
    expect(permissionPrompt({ requestId: "d1", toolCallId: "c1", toolName: "write", kind: "change", path: "/p/new.md" }).question).toBe("Pi wants to write this file:");
  });

  it("says afterwards on whose authority the call ran or was refused", () => {
    expect(permissionRemark("once")).toBe("You allowed this once.");
    expect(permissionRemark("standing")).toContain("without asking");
    expect(permissionRemark("blocked")).toContain("You were not asked");
    expect(permissionRemark(undefined)).toBe("");
    expect(statusText("error", run({ status: "error", permission: "denied" }), "shell")).toBe("denied");
    expect(statusText("error", run({ status: "error", permission: "blocked" }), "read")).toBe("blocked");
    expect(statusText("asking", run({ status: "running" }), "shell")).toBe("needs your permission");
  });

  describe("questionPlace", () => {
    const done = (permission: "project" | "once" | "saved" | "local") => ({ permission, started: true });
    const asking = { permission: undefined, started: false };
    const queued = { permission: undefined, started: false };

    it("says nothing about the only question", () => {
      expect(questionPlace([asking], 0)).toBe("");
      expect(questionPlace([done("local"), done("saved"), asking], 2)).toBe(""); // nobody was asked about the others
    });

    it("tells a new question from the one just answered, and counts the calls behind it", () => {
      expect(questionPlace([done("project"), done("project"), asking, queued], 2)).toBe("A new question: you answered 2 others in this step, and this one is different. 1 more call waits behind it and may ask too.");
      expect(questionPlace([done("once"), asking], 1)).toBe("A new question: you answered 1 other in this step, and this one is different.");
    });

    it("does not count the calls the question itself covers", () => {
      expect(questionPlace([asking, queued, queued], 0, 2)).toBe("");
    });

    it("says what waits behind the first question", () => {
      expect(questionPlace([asking, queued, queued], 0)).toBe("2 more calls wait behind this one and may ask too.");
    });
  });

  describe("a question about several commands", () => {
    it("names how many, lists them, and makes each answer say it is for all", () => {
      const prompt = permissionPrompt({ requestId: "d1", toolCallId: "c1", toolName: "bash", kind: "internet", command: "X=1 a", also: ["X=1 b", "X=1 c"], publish: false, names: [], rules: ["=X=1 a", "=X=1 b", "=X=1 c"], choices: ["once", "project", "all", "each", "deny"] });
      expect(prompt.question).toBe("Pi wants to run these 3 commands, which reach the internet:");
      expect(prompt.subjects).toEqual(["X=1 a", "X=1 b", "X=1 c"]);
      expect(prompt.choices.map((c) => c.label)).toEqual(["Allow all 3 once", "Always allow these 3 exact commands in this project", "Always, in all projects", "Decide one by one", "Deny all 3"]);
    });

    it("keeps a question about one command as it was", () => {
      const prompt = permissionPrompt({ requestId: "d1", toolCallId: "c1", toolName: "bash", kind: "command", command: "ls" });
      expect(prompt.subjects).toEqual(["ls"]);
      expect(prompt.choices.map((c) => c.label)).toEqual(["Allow once", "Allow this exact command for the session", "Deny"]);
    });
  });
});
