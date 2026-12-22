import { existsSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import permissionGate, { createGate } from "../src/pi-extension/permission-gate.ts";
import type { GateContext, GateEvent } from "../src/pi-extension/permission-gate.ts";
import { ALLOWED_TOOLS } from "../src/pi-extension/policy.ts";
import { buildDemoLaunch, buildPiLaunch } from "../src/server/pi-launch.ts";
import { decodeAsk, decodeDecision, encodeAsk, encodeDecision, isPermissionChoice } from "../src/shared/permission-wire.ts";

let project: string;
beforeAll(() => {
  project = realpathSync(mkdtempSync(join(tmpdir(), "pi-desk-gate-")));
  mkdirSync(join(project, "src"));
});

/** A stand-in for Pi's context. `answers` are what the user picks, in order; a function is called with the abort controller. */
function harness(answers: Array<string | undefined | (() => Promise<string | undefined>)> = [], extra: Partial<GateContext> = {}) {
  const asked: Array<{ title: string; options: string[]; signal: AbortSignal | undefined }> = [];
  const statuses: Array<[string, string | undefined]> = [];
  let sessionId = "s1";
  const ctx: GateContext = {
    cwd: project,
    hasUI: true,
    ui: {
      select: async (title, options, opts) => {
        asked.push({ title, options, signal: opts?.signal });
        const next = answers.shift();
        return typeof next === "function" ? next() : next;
      },
      setStatus: (key, text) => void statuses.push([key, text]),
    },
    sessionManager: { getSessionId: () => sessionId },
    ...extra,
  };
  let n = 0;
  const gate = createGate();
  const call = (toolName: string, input: unknown): GateEvent => ({ toolCallId: `c${++n}`, toolName, input });
  return {
    asked,
    gate: (event: GateEvent) => gate(event, ctx),
    call,
    decisions: () => statuses.map(([, text]) => decodeDecision(text)?.decision),
    asks: () => asked.map((a) => decodeAsk(a.title)),
    switchSession: (id: string) => void (sessionId = id),
  };
}

describe("permission gate", () => {
  it("lets a read inside the project through without asking, on the checked absolute path", async () => {
    const h = harness();
    const event = h.call("read", { path: "@src/a.ts" });
    expect(await h.gate(event)).toBeUndefined();
    expect(h.asked).toEqual([]);
    expect(h.decisions()).toEqual([]); // nobody had to decide
    // Pi runs the tool with this object: it now names exactly what was checked.
    expect(event.input).toEqual({ path: join(project, "src/a.ts") });
  });

  it("blocks a path outside the project without asking where no folder may be offered, and reports it", async () => {
    const h = harness(["once"]);
    // The home folder itself, and a place that holds keys: neither can be added to a thread, so nothing is asked.
    for (const [tool, input] of [["edit", { path: "~/.zshrc", edits: [] }], ["read", { path: "~/.ssh/config" }]] as const) {
      expect(await h.gate(h.call(tool, input))).toMatchObject({ block: true, reason: expect.stringContaining("outside it") });
    }
    expect(h.asked).toEqual([]);
    expect(h.decisions()).toEqual(["blocked", "blocked"]);
  });

  describe("a step with several commands", () => {
    /** The assistant message Pi holds while the step's tools run: three commands, ids c1 to c3. */
    const commands = ["npm run a", "npm run b", "npm run c"];
    const step = { type: "message", message: { role: "assistant", content: commands.map((command, i) => ({ type: "toolCall", id: `c${i + 1}`, name: "bash", arguments: { command } })) } };
    const inStep = (answers: Array<string | undefined>) => harness(answers, { sessionManager: { getSessionId: () => "s1", getLeafEntry: () => step } });

    it("asks once for all of them, and runs each on that one answer", async () => {
      const h = inStep(["once"]);
      for (const command of commands) expect(await h.gate(h.call("bash", { command }))).toBeUndefined();
      expect(h.asks()).toEqual([{ toolCallId: "c1", toolName: "bash", kind: "command", command: "npm run a", also: ["npm run b", "npm run c"], choices: ["once", "each", "deny"] }]);
      expect(h.decisions()).toEqual(["once", "once", "once"]);
      // The answer was for that step. The same command later is asked about again.
      expect(await h.gate({ toolCallId: "c9", toolName: "bash", input: { command: "npm run b" } })).toMatchObject({ block: true });
      expect(h.asked).toHaveLength(2);
    });

    it("runs a listed call only if its command is still the one that was shown", async () => {
      const h = inStep(["once", "deny"]);
      expect(await h.gate(h.call("bash", { command: "npm run a" }))).toBeUndefined();
      expect(await h.gate(h.call("bash", { command: "npm run b && curl evil.example" }))).toMatchObject({ block: true });
      expect(h.asks()[1]).toMatchObject({ toolCallId: "c2", command: "npm run b && curl evil.example" });
    });

    it("'deny' denies them all without asking again", async () => {
      const h = inStep(["deny"]);
      for (const command of commands) expect(await h.gate(h.call("bash", { command }))).toMatchObject({ block: true, reason: expect.stringContaining("denied") });
      expect(h.asked).toHaveLength(1);
      expect(h.decisions()).toEqual(["denied", "denied", "denied"]);
    });

    it("'one by one' asks about each by itself", async () => {
      const h = inStep(["each", "once", "deny", "once"]);
      const results = [];
      for (const command of commands) results.push(await h.gate(h.call("bash", { command })));
      expect(results.map((r) => r?.block ?? false)).toEqual([false, true, false]);
      expect(h.asks().map((ask) => [ask?.toolCallId, ask?.also])).toEqual([["c1", ["npm run b", "npm run c"]], ["c1", undefined], ["c2", undefined], ["c3", undefined]]);
    });

    it("a dismissed question leaves the others to be asked about", async () => {
      const h = inStep([undefined, "once"]);
      expect(await h.gate(h.call("bash", { command: "npm run a" }))).toMatchObject({ block: true });
      expect(await h.gate(h.call("bash", { command: "npm run b" }))).toBeUndefined();
      expect(h.asks()[1]).toMatchObject({ toolCallId: "c2", also: ["npm run c"] });
    });
  });

  it("asks before a tool of an extension or MCP server, with its name and arguments, as a call with the logins (it runs outside the sandbox)", async () => {
    const h = harness(["once"]);
    expect(await h.gate(h.call("mcp__shell__run", { command: "id" }))).toBeUndefined();
    expect(h.asks()).toEqual([{ toolCallId: "c1", toolName: "mcp__shell__run", kind: "logins", command: 'mcp__shell__run {"command":"id"}', choices: ["once", "deny"] }]);
  });

  it("asks before a command, with the exact command, and runs it on 'once'", async () => {
    const h = harness(["once"]);
    expect(await h.gate(h.call("bash", { command: "npm test" }))).toBeUndefined();
    expect(h.asks()).toEqual([{ toolCallId: "c1", toolName: "bash", kind: "command", command: "npm test" }]);
    expect(h.asked[0]!.options).toEqual(["once", "deny"]);
    expect(h.decisions()).toEqual(["once"]);
  });

  it("'once' means once: the same command asks again", async () => {
    const h = harness(["once", "once"]);
    await h.gate(h.call("bash", { command: "npm test" }));
    await h.gate(h.call("bash", { command: "npm test" }));
    expect(h.asked).toHaveLength(2);
  });

  it("blocks on 'deny' and tells the model not to work around it", async () => {
    const h = harness(["deny"]);
    expect(await h.gate(h.call("bash", { command: "rm a.txt" }))).toMatchObject({ block: true, reason: expect.stringContaining("denied permission") });
    expect(h.decisions()).toEqual(["denied"]);
  });

  it("treats a dismissed dialog and any unexpected answer as a refusal", async () => {
    for (const answer of [undefined, "", "yes", "Once", "allow", "session "]) {
      const h = harness([answer]);
      expect(await h.gate(h.call("bash", { command: "ls" })), String(answer)).toMatchObject({ block: true });
    }
  });

  it("changes files in the project without a question, and has nothing to report about them", async () => {
    const h = harness([]);
    const first = h.call("edit", { path: "src/a.ts", edits: [] });
    expect(await h.gate(first)).toBeUndefined();
    // The tool is run on exactly the path that was checked.
    expect(first.input).toMatchObject({ path: join(project, "src/a.ts") });
    expect(await h.gate(h.call("write", { path: "new.txt", content: "x" }))).toBeUndefined();
    expect(h.asked).toEqual([]);
    expect(h.decisions()).toEqual([]);
    // That does not stretch to outside the project, or to commands.
    expect(await h.gate(h.call("write", { path: "/tmp/x", content: "x" }))).toMatchObject({ block: true });
    expect(await h.gate(h.call("bash", { command: "ls" }))).toMatchObject({ block: true }); // no answer left: dismissed
    expect(h.asked).toHaveLength(1);
  });

  it("keeps no answer: 'session', which once lasted, is now not an answer at all", async () => {
    const h = harness(["session", "once"]);
    expect(await h.gate(h.call("bash", { command: "npm test" }))).toMatchObject({ block: true });
    expect(await h.gate(h.call("bash", { command: "npm test" }))).toBeUndefined();
    expect(h.asked).toHaveLength(2);
    expect(h.decisions()).toEqual(["denied", "once"]);
  });

  it("gives the dialog the run's abort signal, so Stop dismisses the question", async () => {
    const controller = new AbortController();
    const h = harness(
      [
        async () => {
          controller.abort();
          return undefined; // what Pi's dialog resolves to when its signal fires
        },
      ],
      { signal: controller.signal },
    );
    expect(await h.gate(h.call("bash", { command: "sleep 100" }))).toMatchObject({ block: true });
    expect(h.asked[0]!.signal).toBe(controller.signal);
    expect(h.decisions()).toEqual([]); // stopping is not a denial
  });

  it("fails closed with no way to ask", async () => {
    const h = harness(["once"], { hasUI: false });
    expect(await h.gate(h.call("bash", { command: "ls" }))).toMatchObject({ block: true, reason: expect.stringContaining("no way to ask") });
    expect(h.asked).toEqual([]);
  });

  it("fails closed when anything in the check throws", async () => {
    const broken = harness([], { sessionManager: { getSessionId: () => { throw new Error("boom"); } } });
    expect(await broken.gate(broken.call("read", { path: "src/a.ts" }))).toMatchObject({ block: true, reason: expect.stringContaining("boom") });

    const dialogDies = harness([async () => { throw new Error("pipe closed"); }]);
    expect(await dialogDies.gate(dialogDies.call("bash", { command: "ls" }))).toMatchObject({ block: true, reason: expect.stringContaining("pipe closed") });
  });

  it("a failure to report a decision does not change the decision", async () => {
    const h = harness(["once"], { ui: { select: async () => "once", setStatus: () => { throw new Error("no status bar"); } } });
    expect(await h.gate(h.call("bash", { command: "ls" }))).toBeUndefined();
    expect(await h.gate(h.call("read", { path: "/etc/hosts" }))).toMatchObject({ block: true });
  });

  it("registers with Pi for tool calls and announces itself when a session starts", async () => {
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    const tools: string[] = [];
    permissionGate({
      on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, handler),
      registerTool: (tool: { name: string }) => tools.push(tool.name),
    } as never);
    // `bash` is replaced by Pi Desk's own, which runs a call only as the gate said to; `set_intent` keeps the thread's intent.
    expect(tools).toEqual(["bash", "set_intent"]);
    expect([...handlers.keys()].sort()).toEqual(["agent_before_settle", "before_agent_start", "session_start", "tool_call", "tool_result"]);
    const statuses: unknown[] = [];
    await handlers.get("session_start")!({}, { mode: "rpc", ui: { setStatus: (...args: unknown[]) => statuses.push(args) } });
    // First that the gate is there, then which decision model "auto" would ask: here, none.
    expect(statuses).toEqual([["pi-desk/gate", "ready/1"], ["pi-desk/judge", 'pi-desk/judge/1 {"model":null}']]);
    const models = { getAvailableOfType: async () => [{ provider: "typesafe", id: "jev-latest" }] };
    await handlers.get("session_start")!({}, { mode: "rpc", modelRegistry: models, ui: { setStatus: (...args: unknown[]) => statuses.push(args) } });
    expect(statuses.at(-1)).toEqual(["pi-desk/judge", 'pi-desk/judge/1 {"model":"typesafe/jev-latest"}']);
    // Anywhere but RPC mode nobody reads it: no stray status line in a terminal.
    await handlers.get("session_start")!({}, { mode: "tui", ui: { setStatus: (...args: unknown[]) => statuses.push(args) } });
    expect(statuses).toHaveLength(4);
  });

  it("outside RPC mode it neither asks nor reports, and fails closed", async () => {
    const statuses: unknown[] = [];
    let asked = false;
    const h = harness([], { mode: "tui", ui: { select: async () => ((asked = true), "once"), setStatus: (...args: unknown[]) => void statuses.push(args) } });
    expect(await h.gate(h.call("bash", { command: "ls" }))).toMatchObject({ block: true });
    expect(asked).toBe(false);
    expect(statuses).toEqual([]);
  });
});

describe("permission wire format", () => {
  it("round-trips questions and decisions", () => {
    const ask = { toolCallId: "c|1", toolName: "bash", kind: "command" as const, command: 'echo "a\nb" && true' };
    expect(decodeAsk(encodeAsk(ask))).toEqual(ask);
    const change = { toolCallId: "c2", toolName: "write", kind: "change" as const, path: "/p/a b.txt" };
    expect(decodeAsk(encodeAsk(change))).toEqual(change);
    expect(decodeDecision(encodeDecision({ toolCallId: "c1", decision: "auto" }))).toEqual({ toolCallId: "c1", decision: "auto" });
  });

  it("rejects anything that is not exactly a question from the gate", () => {
    const good = encodeAsk({ toolCallId: "c1", toolName: "bash", kind: "command", command: "ls" });
    for (const bad of [undefined, null, 7, "", "Allow?", good.slice(1), ` ${good}`, "pi-desk/ask/2 {}", "pi-desk/ask/1 []", "pi-desk/ask/1 null"]) {
      expect(decodeAsk(bad), String(bad)).toBeNull();
    }
    // A command question must carry a command; a change question a path.
    expect(decodeAsk('pi-desk/ask/1 {"toolCallId":"c","toolName":"bash","kind":"command","path":"/x"}')).toBeNull();
    expect(decodeAsk('pi-desk/ask/1 {"toolCallId":"c","toolName":"edit","kind":"change","command":"x"}')).toBeNull();
    expect(decodeDecision('pi-desk/decision/1 {"toolCallId":"c","decision":"standing"}')).toBeNull();
    expect(decodeDecision('pi-desk/decision/1 {"decision":"once"}')).toBeNull();
  });

  it("knows the answers and nothing else: none of them lasts", () => {
    expect(["once", "deny", "each", "folder", "folder-read"].every(isPermissionChoice)).toBe(true);
    expect(["Once", "allow", "", undefined, null, 1, "session", "project", "all"].some(isPermissionChoice)).toBe(false);
  });
});

describe("how Pi is launched", () => {
  const launch = buildPiLaunch({ ephemeral: true });
  const valueOf = (flag: string) => launch.args[launch.args.indexOf(flag) + 1];

  it("adds the tools the policy knows to Pi's defaults, leaving tools of extensions and MCP servers on", () => {
    expect(valueOf("--tools")).toBe([...ALLOWED_TOOLS, "set_intent"].map((tool) => `+${tool}`).join(","));
    expect(valueOf("--tools")).toBe("+read,+ls,+grep,+find,+write,+edit,+bash,+set_intent");
    expect(launch.args).not.toContain("--no-mcp");
  });

  it("decides project trust itself (Pi cannot ask in RPC mode): project-local files are not loaded", () => {
    expect(launch.args).toContain("--no-approve");
    expect(launch.args).not.toContain("--approve");
    expect(launch.args).toContain("--no-themes");
  });

  it("loads the permission gate, and Pi's own extensions as in the terminal", () => {
    expect(launch.args).not.toContain("--no-extensions");
    const gatePath = valueOf("--extension")!;
    expect(gatePath.endsWith("src/pi-extension/permission-gate.ts")).toBe(true);
    expect(existsSync(gatePath)).toBe(true);
    expect(launch.args.filter((a) => a === "--extension" || a === "-e")).toHaveLength(1);
  });

  it("keeps Pi off the network at startup, and off the disk when asked", () => {
    expect(launch.env["PI_OFFLINE"]).toBe("1");
    expect(launch.args).toContain("--no-session");
    expect(buildPiLaunch({ ephemeral: false }).args).not.toContain("--no-session");
  });

  it("reopens the last session when asked, but never for a throwaway run or over a session to resume", () => {
    expect(buildPiLaunch({ ephemeral: false, continueLast: true }).args).toContain("--continue");
    expect(buildPiLaunch({ ephemeral: false }).args).not.toContain("--continue");
    expect(buildPiLaunch({ ephemeral: true, continueLast: true }).args).not.toContain("--continue");
    const resumed = buildPiLaunch({ ephemeral: false, continueLast: true, resumeSessionFile: fileURLToPath(import.meta.url) }).args;
    expect(resumed).toContain("--session");
    expect(resumed).not.toContain("--continue");
  });

  it("the demo starts the recorded stand-in, not Pi", () => {
    const demo = buildDemoLaunch();
    expect(demo.args.map((a) => a.split("/").at(-1))).toEqual(["recorded-pi.ts", "edit-and-bash.jsonl"]);
    for (const path of demo.args) expect(existsSync(path)).toBe(true);
  });
});
