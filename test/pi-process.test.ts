import { describe, expect, it, vi } from "vitest";
import type { PiRecord } from "../src/shared/pi-records.ts";
import { PiCommandError, PiProcess, PiProcessGoneError, PiTimeoutError } from "../src/server/transport/pi-process.ts";
import type { PiExitInfo } from "../src/server/transport/pi-process.ts";
import { FakeChild, flush, until } from "./helpers/fake-child.ts";

function setup(options: { defaultTimeoutMs?: number; shutdownGraceMs?: number } = {}) {
  const child = new FakeChild();
  const records: PiRecord[] = [];
  const exits: PiExitInfo[] = [];
  const pi = new PiProcess(
    { command: "pi", args: ["--mode", "rpc"], cwd: "/project", env: {}, spawn: () => child, ...options },
    { onRecord: (r) => records.push(r), onExit: (info) => exits.push(info) },
  );
  pi.start();
  return { child, pi, records, exits };
}

describe("PiProcess: commands and responses", () => {
  it("adds an id to each command and resolves with the response data", async () => {
    const { child, pi } = setup();
    child.onCommand = (c) => child.ok(c, { disposition: "started" });
    await expect(pi.request({ type: "prompt", message: "hi" })).resolves.toEqual({ disposition: "started" });
    expect(child.received[0]).toMatchObject({ type: "prompt", message: "hi", id: expect.any(String) });
  });

  it("matches responses by id, not by arrival order", async () => {
    const { child, pi } = setup();
    const first = pi.request({ type: "get_state" });
    const second = pi.request({ type: "get_messages" });
    await until(() => child.received.length === 2);
    child.ok(child.received[1]!, { messages: [] }); // answer the second one first
    child.ok(child.received[0]!, { sessionId: "s1" });
    await expect(second).resolves.toEqual({ messages: [] });
    await expect(first).resolves.toEqual({ sessionId: "s1" });
  });

  it("rejects with PiCommandError when Pi answers success: false", async () => {
    const { child, pi } = setup();
    child.onCommand = (c) => child.fail(c, "Model not found: x/y");
    await expect(pi.request({ type: "set_model", provider: "x", modelId: "y" })).rejects.toThrow(PiCommandError);
  });

  it("rejects with PiTimeoutError when no response arrives, and reports the late one as unmatched", async () => {
    const { child, pi, records } = setup({ defaultTimeoutMs: 20 });
    await expect(pi.request({ type: "get_state" })).rejects.toThrow(PiTimeoutError);
    child.ok(child.received[0]!, {});
    await until(() => records.length === 1);
    expect(records[0]!.kind).toBe("response");
  });

  it("refuses commands before start and after exit", async () => {
    const pi = new PiProcess({ command: "pi", args: [], cwd: "/", env: {}, spawn: () => new FakeChild() }, { onRecord() {}, onExit() {} });
    await expect(pi.request({ type: "get_state" })).rejects.toThrow(PiProcessGoneError);
  });
});

describe("PiProcess: stdout records", () => {
  it("delivers events, unknown records and malformed lines in order, without stopping", async () => {
    const { child, records } = setup();
    child.emitRecord({ type: "agent_start" });
    child.emitRaw("this is not json\n");
    child.emitRecord({ type: "event_from_the_future" });
    child.emitRaw("\n"); // blank lines are skipped
    child.emitRecord({ type: "agent_settled", aborted: false });
    await until(() => records.length === 4);
    expect(records.map((r) => r.kind)).toEqual(["event", "malformed", "unknown", "event"]);
  });

  it("handles a record split across chunks", async () => {
    const { child, records } = setup();
    child.emitRaw('{"type":"agent_');
    await flush();
    expect(records).toHaveLength(0);
    child.emitRaw('settled","aborted":true}\n');
    await until(() => records.length === 1);
    expect(records[0]).toEqual({ kind: "event", event: { type: "agent_settled", aborted: true } });
  });

  it("keeps reading after a consumer throws", async () => {
    const child = new FakeChild();
    const seen: string[] = [];
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const pi = new PiProcess(
      { command: "pi", args: [], cwd: "/", env: {}, spawn: () => child },
      {
        onRecord(r) {
          seen.push(r.kind);
          if (seen.length === 1) throw new Error("consumer bug");
        },
        onExit() {},
      },
    );
    pi.start();
    child.emitRecord({ type: "agent_start" });
    child.emitRecord({ type: "turn_start" });
    await until(() => seen.length === 2);
    expect(errorLog).toHaveBeenCalled();
    errorLog.mockRestore();
  });
});

describe("PiProcess: the process going away", () => {
  it("on a crash: rejects everything pending and reports the exit once, with stderr", async () => {
    const { child, pi, exits } = setup();
    const pending = pi.request({ type: "prompt", message: "hi" });
    child.stderr.write("Error: provider exploded\n");
    await flush();
    child.exit(1, null);
    await expect(pending).rejects.toThrow(PiProcessGoneError);
    expect(exits).toEqual([{ code: 1, signal: null, expected: false, stderrTail: "Error: provider exploded\n" }]);
    expect(pi.isRunning).toBe(false);
    await expect(pi.request({ type: "get_state" })).rejects.toThrow(PiProcessGoneError);
  });

  it("delivers records written just before the exit, then reports the exit", async () => {
    const { child, records, exits } = setup();
    child.emitRecord({ type: "agent_settled", aborted: false });
    child.exit(0, null);
    await until(() => exits.length === 1);
    expect(records).toHaveLength(1);
  });

  it("reports a truncated final record as malformed", async () => {
    const { child, records, exits } = setup();
    child.emitRaw('{"type":"agent_st');
    child.exit(137, "SIGKILL");
    await until(() => exits.length === 1);
    expect(records.map((r) => r.kind)).toEqual(["malformed"]);
    expect(exits[0]).toMatchObject({ signal: "SIGKILL", expected: false });
  });

  it("reports a failure to spawn through onExit instead of throwing", () => {
    const exits: PiExitInfo[] = [];
    const pi = new PiProcess(
      {
        command: "/nope/pi",
        args: [],
        cwd: "/",
        env: {},
        spawn: () => {
          throw new Error("spawn ENOENT");
        },
      },
      { onRecord() {}, onExit: (info) => exits.push(info) },
    );
    expect(() => pi.start()).not.toThrow();
    expect(exits).toEqual([{ code: null, signal: null, expected: false, stderrTail: "", spawnError: "spawn ENOENT" }]);
  });

  it("stop(): closing stdin is enough when Pi cooperates, and the exit is marked expected", async () => {
    const { child, pi, exits } = setup();
    await pi.stop();
    expect(child.signals).toEqual([]);
    expect(exits).toEqual([{ code: 0, signal: null, expected: true, stderrTail: "" }]);
  });

  it("stop(): escalates to SIGTERM, then SIGKILL, when Pi does not exit", async () => {
    const { child, pi, exits } = setup({ shutdownGraceMs: 15 });
    child.exitOnStdinEnd = false;
    child.dieOn = ["SIGKILL"];
    await pi.stop();
    expect(child.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(exits[0]).toMatchObject({ signal: "SIGKILL", expected: true });
  });

  it("does not crash the server when stdin breaks (EPIPE)", async () => {
    const { child, pi } = setup();
    child.stdin.destroy(new Error("write EPIPE"));
    await flush();
    void pi.request({ type: "get_state" }, { timeoutMs: 10 }).catch(() => {});
    await flush();
    expect(pi.isRunning).toBe(true); // only 'exit' decides that the process is gone
  });
});
