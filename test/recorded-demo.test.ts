/**
 * End to end, minus the model: the real host and transport drive a real child
 * process (the recorded stand-in for Pi) over real pipes.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentHost } from "../src/server/agent-host.ts";
import { buildDemoLaunch } from "../src/server/pi-launch.ts";
import type { PermissionChoice } from "../src/shared/permission-wire.ts";
import type { AssistantItem, PermissionRequest } from "../src/shared/state/app-state.ts";
import { until } from "./helpers/fake-child.ts";

let host: AgentHost | undefined;
afterEach(async () => {
  await host?.stop();
  host = undefined;
});

function startDemo(pace: string): AgentHost {
  const launch = buildDemoLaunch();
  host = new AgentHost({
    projectDir: mkdtempSync(join(tmpdir(), "pi-desk-demo-test-")),
    launch: () => ({ ...launch, env: { ...launch.env, RECORDED_PI_PACE: pace } }),
  });
  return host;
}

/** Answer every permission question as it opens, like a user clicking. Returns what was asked. */
function answerWith(h: AgentHost, choose: (request: PermissionRequest) => PermissionChoice | "leave"): PermissionRequest[] {
  const asked: PermissionRequest[] = [];
  h.subscribe((msg) => {
    if (msg.kind !== "action" || msg.action.type !== "permission_requested") return;
    const request = msg.action.request;
    asked.push(request);
    const choice = choose(request);
    // Answer on a later tick: a real answer never arrives inside the dispatch that announced the question.
    if (choice !== "leave") setTimeout(() => h.answerPermission(request.requestId, choice), 0);
  });
  return asked;
}

const toolRuns = (h: AgentHost) => Object.values(h.getState().tools);
const idle = (h: AgentHost) => h.getState().run.phase === "idle";
const finished = (h: AgentHost, tools: number) => idle(h) && toolRuns(h).length === tools && h.getState().timeline.at(-1)?.kind === "assistant";

describe("the recorded demo, through the real host and transport", () => {
  it("plays a whole run when every question is answered 'once': five tool calls, a question for each command", async () => {
    const h = startDemo("0");
    const asked = answerWith(h, () => "once");
    await h.start();
    expect(h.getState().agent.phase).toBe("ready"); // the stand-in announced its gate
    expect(h.getState().session?.model?.name).toBe("Recorded demo (no model)");

    await h.prompt("show me the tool cards");
    await until(() => finished(h, 5));

    const s = h.getState();
    expect(s.timeline[0]).toMatchObject({ kind: "user", text: "show me the tool cards" });
    expect(asked.map((a) => `${a.toolName}:${a.kind}`)).toEqual(["bash:command", "bash:command"]);
    expect(asked[0]!.command).toContain("seq 1 30");
    // File changes ran without a question, so nobody decided anything about them.
    expect(toolRuns(h).map((t) => `${t.name}:${t.status}:${t.permission}`)).toEqual([
      "edit:done:undefined",
      "bash:done:once",
      "bash:error:once",
      "edit:error:undefined",
      "write:done:undefined",
    ]);
    expect(s.permissions).toEqual([]);
    expect(s.timeline.at(-1)).toMatchObject({ kind: "assistant", status: "complete" });
    expect(s.diagnostics).toEqual({ malformed: 0, unknown: 0 });
  });

  it("holds the tool until the question is answered", async () => {
    const h = startDemo("0");
    answerWith(h, () => "leave");
    await h.start();
    await h.prompt("wait for me");
    await until(() => h.getState().permissions.length === 1);
    await new Promise((r) => setTimeout(r, 150)); // plenty of time for a replay at full speed
    const s = h.getState();
    expect(s.run.phase).toBe("running");
    expect(toolRuns(h)).toHaveLength(2);
    expect(toolRuns(h)[0]).toMatchObject({ name: "edit", status: "done" }); // the edit before it was not asked about
    expect(toolRuns(h)[0]!.patch).toContain("@@");
    expect(toolRuns(h)[1]).toMatchObject({ name: "bash", status: "running", output: "" }); // nothing ran

    h.answerPermission(s.permissions[0]!.requestId, "once");
    await until(() => toolRuns(h)[1]?.status === "done");
    expect(toolRuns(h)[1]!.output).toContain("check 1 of 30");
  });

  it("a denied call does not run: no output, no patch, and the run carries on", async () => {
    const h = startDemo("0");
    answerWith(h, (request) => (request.toolName === "bash" ? "deny" : "once"));
    await h.start();
    await h.prompt("deny the commands");
    await until(() => finished(h, 5));

    const runs = toolRuns(h);
    expect(runs.map((t) => `${t.name}:${t.status}:${t.permission}`)).toEqual([
      "edit:done:undefined",
      "bash:error:denied",
      "bash:error:denied",
      "edit:error:undefined",
      "write:done:undefined",
    ]);
    expect(runs[1]!.output).toBe("The user denied permission for this call.");
    expect(runs[1]!.output).not.toContain("check 1 of 30");
    expect(runs[1]!.exitCode).toBeUndefined();
  });

  it("an answer is for the call it was asked about: the same commands are asked about again", async () => {
    const h = startDemo("0");
    const asked = answerWith(h, () => "once");
    await h.start();
    await h.prompt("one");
    await until(() => finished(h, 5));
    // Two questions: one for each command. The edits and the write are not asked about.
    expect(asked.map((a) => a.toolName)).toEqual(["bash", "bash"]);
    expect(toolRuns(h).map((t) => t.permission)).toEqual([undefined, "once", "once", undefined, undefined]);

    await h.prompt("two");
    await until(() => finished(h, 10));
    expect(asked).toHaveLength(4); // the same commands again, and each is asked about again
    expect(toolRuns(h).slice(5).map((t) => t.permission)).toEqual([undefined, "once", "once", undefined, undefined]);

    const s = h.getState();
    expect(s.timeline.filter((it) => it.kind === "user").map((it) => it.text)).toEqual(["one", "two"]);
    const calls = s.timeline.filter((it): it is AssistantItem => it.kind === "assistant").flatMap((it) => it.blocks.filter((b) => b.type === "toolCall"));
    expect(new Set(calls.map((c) => c.toolCallId)).size).toBe(10);
  });

  it("Stop while a question is open: the question goes away and the call never runs", async () => {
    const h = startDemo("0");
    answerWith(h, () => "leave");
    await h.start();
    await h.prompt("stop me");
    await until(() => h.getState().permissions.length === 1);
    await h.abort();
    await until(() => idle(h));

    const s = h.getState();
    expect(s.run).toEqual({ phase: "idle", lastAborted: true });
    expect(s.permissions).toEqual([]);
    expect(toolRuns(h)).toHaveLength(2);
    expect(toolRuns(h)[1]).toMatchObject({ name: "bash", status: "interrupted", output: "" });
    expect(toolRuns(h)[1]!.permission).toBeUndefined();
  });

  it("stops mid-command: the tool that was running is shown as interrupted, with the output it had", async () => {
    const h = startDemo("1");
    answerWith(h, () => "once");
    await h.start();
    await h.prompt("stop me");
    await until(() => toolRuns(h).some((t) => t.name === "bash" && t.status === "running" && t.output.includes("check 2")), 10_000);
    await h.abort();
    await until(() => idle(h));

    const s = h.getState();
    expect(s.run).toEqual({ phase: "idle", lastAborted: true });
    const bash = toolRuns(h).find((t) => t.name === "bash")!;
    expect(bash).toMatchObject({ status: "interrupted", permission: "once" });
    expect(bash.output).toContain("check 1 of 30");
    expect(toolRuns(h).find((t) => t.name === "edit")?.status).toBe("done");
    // The stand-in is still alive and takes the next prompt.
    await h.prompt("again");
    await until(() => h.getState().run.phase === "running");
  }, 20_000);
});
