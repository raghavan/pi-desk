import { describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isCheckCommand, isCodeFile } from "../src/shared/checks.ts";
import { MAX_NUDGES, VERIFY_MESSAGE, registerVerifyGate } from "../src/pi-extension/verify-gate.ts";

function setup() {
  const handlers: Record<string, (event: any, ctx: any) => any> = {};
  const pi = { on: vi.fn((name: string, fn: (event: any, ctx: any) => any) => { handlers[name] = fn; }) };
  registerVerifyGate(pi as unknown as ExtensionAPI);
  const ctx = { signal: undefined as AbortSignal | undefined };
  return {
    ctx,
    prompt: () => handlers["before_agent_start"]!({ type: "before_agent_start" }, ctx),
    edit: (path: string, toolName = "edit", isError = false) => handlers["tool_result"]!({ type: "tool_result", toolName, input: { path }, isError }, ctx),
    bash: (command: string, isError = false) => handlers["tool_result"]!({ type: "tool_result", toolName: "bash", input: { command }, isError }, ctx),
    settle: (outcome = "completed") => handlers["agent_before_settle"]!({ type: "agent_before_settle", outcome, entries: [], continue: false, context: {} }, ctx),
  };
}

describe("verify gate", () => {
  it("recognises code files and check commands", () => {
    expect(isCodeFile("src/app.ts")).toBe(true);
    expect(isCodeFile("README.md")).toBe(false);
    expect(isCodeFile(undefined)).toBe(false);
    for (const c of ["npm test", "npm run typecheck && npm test", "npx vitest run test/x.test.ts", "pytest -q", "cargo test", "python3 -m unittest", "go vet ./...", "cd /tmp/x && node greet.test.mjs; echo exit=$?", "node test/run.js"]) {
      expect(isCheckCommand(c), c).toBe(true);
    }
    for (const c of ["ls src", "git diff", "cat package.json", "npm install", "node server.js", "cat greet.test.mjs"]) expect(isCheckCommand(c), c).toBe(false);
  });

  it("sends the agent back when code changed and no check ran", () => {
    const t = setup();
    t.prompt();
    t.edit("/p/src/app.ts");
    const result = t.settle();
    expect(result.continue).toBe(true);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({ type: "custom_message", customType: VERIFY_MESSAGE, display: false });
    expect(result.entries[0].content).toContain("app.ts");
  });

  it("lets the answer through when a check ran after the last edit, even a failing one", () => {
    const t = setup();
    t.prompt();
    t.edit("/p/src/app.ts");
    t.bash("npm test", true);
    expect(t.settle()).toBeUndefined();
  });

  it("asks again when the code changed after the last check", () => {
    const t = setup();
    t.prompt();
    t.edit("/p/a.py");
    t.bash("pytest");
    t.edit("/p/b.py");
    expect(t.settle()?.continue).toBe(true);
  });

  it("ignores docs, failed edits, aborted and failed runs", () => {
    const t = setup();
    t.prompt();
    t.edit("/p/README.md");
    t.edit("/p/x.ts", "edit", true);
    expect(t.settle()).toBeUndefined();
    t.edit("/p/x.ts");
    expect(t.settle("aborted")).toBeUndefined();
    expect(t.settle("error")).toBeUndefined();
  });

  it("asks once per batch of edits and at most MAX_NUDGES times a prompt", () => {
    const t = setup();
    t.prompt();
    t.edit("/p/x.ts");
    expect(t.settle()?.continue).toBe(true);
    expect(t.settle()).toBeUndefined(); // no check exists: the agent said so, no second ask
    for (let i = 1; i < MAX_NUDGES; i++) {
      t.edit("/p/x.ts");
      expect(t.settle()?.continue).toBe(true);
    }
    t.edit("/p/x.ts");
    expect(t.settle()).toBeUndefined();
  });

  it("starts fresh with each prompt", () => {
    const t = setup();
    t.prompt();
    t.edit("/p/x.ts");
    t.settle();
    t.prompt();
    expect(t.settle()).toBeUndefined();
    t.edit("/p/y.go", "write");
    expect(t.settle()?.continue).toBe(true);
  });
});
