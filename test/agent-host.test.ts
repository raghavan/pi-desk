import { describe, expect, it } from "vitest";
import { AgentHost, HostError } from "../src/server/agent-host.ts";
import type { ServerMsg } from "../src/shared/protocol.ts";
import { appReducer } from "../src/shared/state/app-reducer.ts";
import type { AppState } from "../src/shared/state/app-state.ts";
import { assistantMessage, userMessage } from "./helpers/events.ts";
import { fakeSpawner, flush, until } from "./helpers/fake-child.ts";
import type { Command, FakeChild } from "./helpers/fake-child.ts";

const RPC_STATE = {
  thinkingLevel: "medium",
  isStreaming: false,
  isCompacting: false,
  steeringMode: "all",
  followUpMode: "one-at-a-time",
  sessionFile: "/sessions/s1.jsonl",
  sessionId: "s1",
  autoCompactionEnabled: true,
  messageCount: 0,
  pendingMessageCount: 0,
  model: { id: "gpt-x", name: "GPT X", provider: "openai-codex", contextWindow: 400000 },
};

/** Script a FakeChild to behave like a healthy Pi. */
function healthy(child: FakeChild, history: unknown[] = []) {
  child.onCommand = (c: Command) => {
    if (c.type === "get_state") {
      child.announceGate();
      child.ok(c, RPC_STATE);
    } else if (c.type === "get_messages") child.ok(c, { messages: history });
    else if (c.type === "prompt") {
      child.ok(c, { disposition: "started" });
      child.emitRecord({ type: "agent_start" });
      child.emitRecord({ type: "message_start", message: userMessage(String(c["message"])) });
      child.emitRecord({ type: "message_start", message: assistantMessage("", { stopReason: "pending" }) });
      child.emitRecord({ type: "message_update", usage: {}, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hel" } });
    } else if (c.type === "abort") {
      child.emitRecord({ type: "message_end", message: assistantMessage("Hel", { stopReason: "aborted" }) });
      child.emitRecord({ type: "agent_settled", aborted: true });
      child.ok(c);
    }
  };
}

function makeHost(configure: (child: FakeChild, index: number) => void = (c) => healthy(c)) {
  const spawner = fakeSpawner(configure);
  const launches: Array<string | undefined> = [];
  const host = new AgentHost({
    projectDir: "/project",
    spawn: spawner.spawn,
    startupTimeoutMs: 100,
    gateTimeoutMs: 60,
    shutdownGraceMs: 20,
    launch: (resume) => {
      launches.push(resume);
      return { command: "pi", args: ["--mode", "rpc", ...(resume ? ["--session", resume] : [])], env: {} };
    },
  });
  return { host, launches, ...spawner };
}

/** A client that applies snapshot + actions exactly as the browser does. */
function replica(host: AgentHost) {
  const msgs: ServerMsg[] = [];
  let state: AppState | null = null;
  const seqs: number[] = [];
  const onMsg = (msg: ServerMsg) => {
    msgs.push(msg);
    if (msg.kind === "snapshot") state = msg.state;
    else if (msg.kind === "action") {
      seqs.push(msg.seq);
      state = appReducer(state!, msg.action);
    }
  };
  const { snapshot, unsubscribe } = host.subscribe(onMsg);
  onMsg(snapshot);
  return { msgs, seqs, unsubscribe, state: () => state! };
}

describe("AgentHost", () => {
  it("starts Pi in the project folder and becomes ready with session info and history", async () => {
    const { host, calls } = makeHost((c) => healthy(c, [userMessage("old question"), assistantMessage("old answer")]));
    await host.start();
    const s = host.getState();
    expect(calls[0]).toMatchObject({ command: "pi", cwd: "/project" });
    expect(s.agent).toEqual({ phase: "ready" });
    expect(s.session).toMatchObject({ sessionId: "s1", sessionFile: "/sessions/s1.jsonl", model: { name: "GPT X" } });
    expect(s.timeline.map((it) => it.kind)).toEqual(["user", "assistant"]);
  });

  it("relays a prompt to Pi and broadcasts the resulting events with consecutive sequence numbers", async () => {
    const { host, children } = makeHost();
    await host.start();
    const client = replica(host);
    await host.prompt("hello");
    await until(() => host.getState().streamingId !== null);
    expect(children[0]!.received.at(-1)).toMatchObject({ type: "prompt", message: "hello" });
    expect(host.getState().run.phase).toBe("running");
    const first = client.seqs[0]!;
    expect(client.seqs).toEqual(client.seqs.map((_, i) => first + i));
  });

  it("keeps every replica identical to the server state, including one that joins mid-stream", async () => {
    const { host } = makeHost();
    await host.start();
    const early = replica(host);
    await host.prompt("hello");
    await until(() => host.getState().streamingId !== null);
    const late = replica(host); // joins while the reply is streaming
    await host.abort();
    await flush();
    expect(early.state()).toEqual(host.getState());
    expect(late.state()).toEqual(host.getState());
    expect(host.getState().run).toEqual({ phase: "idle", lastAborted: true });
    expect(host.getState().timeline.at(-1)).toMatchObject({ kind: "assistant", status: "aborted" });
  });

  it("stops sending to a client after it unsubscribes", async () => {
    const { host } = makeHost();
    await host.start();
    const client = replica(host);
    client.unsubscribe();
    const count = client.msgs.length;
    await host.prompt("hello");
    await flush();
    expect(client.msgs).toHaveLength(count);
  });

  it("reports a crash, keeps the partial reply, and refuses prompts until restarted", async () => {
    const { host, children } = makeHost();
    await host.start();
    await host.prompt("hello");
    await until(() => host.getState().streamingId !== null);
    children[0]!.stderr.write("fatal: out of memory\n");
    await flush();
    children[0]!.exit(134, null);
    await until(() => host.getState().agent.phase === "crashed");
    const s = host.getState();
    expect(s.agent).toMatchObject({ phase: "crashed", code: 134, stderrTail: "fatal: out of memory\n" });
    expect(s.timeline.at(-1)).toMatchObject({ kind: "assistant", status: "interrupted" });
    expect(s.run.phase).toBe("idle");
    await expect(host.prompt("again")).rejects.toThrow(HostError);
  });

  it("restart() spawns a new process that resumes the same session file", async () => {
    const { host, children, launches } = makeHost();
    await host.start();
    children[0]!.exit(1, null);
    await until(() => host.getState().agent.phase === "crashed");
    await host.restart();
    expect(children).toHaveLength(2);
    expect(launches).toEqual([undefined, "/sessions/s1.jsonl"]);
    expect(host.getState().agent).toEqual({ phase: "ready" });
  });

  it("restart() of a healthy agent stops the old process without reporting a crash", async () => {
    const { host, children } = makeHost();
    await host.start();
    const client = replica(host);
    await host.restart();
    expect(children).toHaveLength(2);
    const phases = client.msgs.flatMap((m) => (m.kind === "action" && m.action.type === "agent_status" ? [m.action.status.phase] : []));
    expect(phases).toEqual(["starting", "ready"]);
  });

  it("reports a Pi that starts but never answers, and shuts it down", async () => {
    const { host, children } = makeHost(() => {}); // never replies
    await host.start();
    expect(host.getState().agent).toMatchObject({ phase: "crashed", detail: expect.stringContaining("did not start") });
    await until(() => children[0]!.stdin.writableEnded);
  });

  it("reports a Pi that cannot be spawned", async () => {
    const host = new AgentHost({
      projectDir: "/project",
      launch: () => ({ command: "pi", args: [], env: {} }),
      spawn: () => {
        throw new Error("spawn ENOENT");
      },
    });
    await host.start();
    expect(host.getState().agent).toMatchObject({ phase: "crashed", detail: "Pi spawn ENOENT" });
  });

  it("counts malformed and unknown output without disturbing the conversation", async () => {
    const { host, children } = makeHost();
    await host.start();
    children[0]!.emitRaw("garbage\n");
    children[0]!.emitRecord({ type: "brand_new_event" });
    await until(() => host.getState().diagnostics.unknown === 1);
    expect(host.getState().diagnostics).toMatchObject({ malformed: 1, unknown: 1 });
    expect(host.getState().agent.phase).toBe("ready");
  });

  it("cancels dialogs it does not understand and shows extension notifications", async () => {
    const { host, children } = makeHost();
    await host.start();
    children[0]!.emitRecord({ type: "extension_ui_request", id: "u1", method: "confirm", title: "Sure?", message: "…" });
    children[0]!.emitRecord({ type: "extension_ui_request", id: "u2", method: "select", title: "Pick one", options: ["a", "b"] });
    children[0]!.emitRecord({ type: "extension_ui_request", id: "u3", method: "notify", message: "heads up", notifyType: "warning" });
    await until(() => children[0]!.received.filter((c) => c.type === "extension_ui_response").length === 2);
    expect(children[0]!.received.slice(-2)).toEqual([
      { type: "extension_ui_response", id: "u1", cancelled: true },
      { type: "extension_ui_response", id: "u2", cancelled: true },
    ]);
    expect(host.getState().permissions).toEqual([]);
    expect(host.getState().timeline.at(-1)).toMatchObject({ kind: "notice", level: "warning", text: "heads up" });
  });

  it("stop() ends the process and marks the agent stopped, not crashed", async () => {
    const { host } = makeHost();
    await host.start();
    await host.stop();
    expect(host.getState().agent).toEqual({ phase: "stopped" });
  });
  describe("queue", () => {
    /** A Pi that also ends a run when told to: `finish(child)` settles it the way Pi does when it is done. */
    const finish = (child: FakeChild, extra: Record<string, unknown> = {}) => {
      child.emitRecord({ type: "message_end", message: assistantMessage("Hello", extra) });
      child.emitRecord({ type: "agent_settled", aborted: false });
    };
    const prompts = (child: FakeChild) => child.received.filter((c) => c.type === "prompt").map((c) => c["message"]);
    const working = async () => {
      const made = makeHost();
      await made.host.start();
      await made.host.prompt("first");
      await until(() => made.host.getState().run.phase === "running");
      return made;
    };

    it("holds messages while Pi works and sends them one at a time, oldest first, as each run ends", async () => {
      const { host, children } = await working();
      const client = replica(host);
      host.enqueue("second");
      host.enqueue("third");
      expect(host.getState().queue.map((m) => m.text)).toEqual(["second", "third"]);
      expect(prompts(children[0]!)).toEqual(["first"]); // nothing reaches Pi while it works

      finish(children[0]!);
      await until(() => host.getState().run.phase === "running");
      expect(prompts(children[0]!)).toEqual(["first", "second"]);
      expect(host.getState().queue.map((m) => m.text)).toEqual(["third"]);

      finish(children[0]!);
      await until(() => prompts(children[0]!).length === 3);
      expect(prompts(children[0]!)).toEqual(["first", "second", "third"]);
      expect(host.getState().queue).toEqual([]);
      expect(client.state()).toEqual(host.getState());
    });

    it("does not send a queued message into the gap between a prompt and the start of its run", async () => {
      const { host, children } = makeHost((child) => {
        healthy(child);
        const usual = child.onCommand!;
        // A Pi that takes the prompt and says nothing yet.
        child.onCommand = (c: Command) => (c.type === "prompt" ? undefined : usual(c));
      });
      await host.start();
      void host.prompt("first");
      host.enqueue("second");
      // A page that has not heard of the first one yet sends another as if Pi were idle: it waits too.
      await host.send("third");
      await flush();
      expect(prompts(children[0]!)).toEqual(["first"]);
      expect(host.getState()).toMatchObject({ queue: [{ text: "second" }, { text: "third" }], queuePaused: false });
    });

    it("takes three messages and refuses a fourth", async () => {
      const { host } = await working();
      for (const text of ["a", "b", "c"]) host.enqueue(text);
      expect(() => host.enqueue("d")).toThrow(HostError);
      expect(host.getState().queue.map((m) => m.text)).toEqual(["a", "b", "c"]);
      // Room again once one is removed.
      host.unqueue(host.getState().queue[1]!.id);
      host.enqueue("d");
      expect(host.getState().queue.map((m) => m.text)).toEqual(["a", "c", "d"]);
      expect(() => host.unqueue("q999")).toThrow(HostError);
    });

    it("waits for you after Stop, and goes on when told to", async () => {
      const { host, children } = await working();
      host.enqueue("second");
      await host.abort();
      await flush();
      expect(host.getState()).toMatchObject({ queuePaused: true, run: { phase: "idle" } });
      expect(prompts(children[0]!)).toEqual(["first"]);

      host.resumeQueue();
      await until(() => host.getState().run.phase === "running");
      expect(prompts(children[0]!)).toEqual(["first", "second"]);
      expect(host.getState()).toMatchObject({ queue: [], queuePaused: false });
    });

    it("waits after a run that ended in an error; a later run that ends well sets it going again", async () => {
      const { host, children } = await working();
      host.enqueue("second");
      finish(children[0]!, { stopReason: "error", errorMessage: "no credit" });
      await flush();
      expect(host.getState().queuePaused).toBe(true);
      expect(prompts(children[0]!)).toEqual(["first"]);

      await host.prompt("try again");
      await until(() => host.getState().run.phase === "running");
      finish(children[0]!);
      await until(() => prompts(children[0]!).length === 3);
      expect(prompts(children[0]!)).toEqual(["first", "try again", "second"]);
    });

    it("sends at once when Pi turns out to be idle, and refuses to resume while it works", async () => {
      const { host, children } = makeHost();
      await host.start();
      host.enqueue("hello");
      await until(() => host.getState().run.phase === "running");
      expect(prompts(children[0]!)).toEqual(["hello"]);
      expect(host.getState().queue).toEqual([]);
      expect(() => host.resumeQueue()).toThrow(HostError);
    });

    it("keeps what is waiting when Pi dies, and does not send it to the new process unasked", async () => {
      const { host, children } = await working();
      host.enqueue("second");
      children[0]!.exit(1, null);
      await until(() => host.getState().agent.phase === "crashed");
      await host.restart();
      await flush();
      expect(host.getState()).toMatchObject({ queuePaused: true, agent: { phase: "ready" } });
      expect(prompts(children[1]!)).toEqual([]);
      host.resumeQueue();
      await until(() => prompts(children[1]!).length === 1);
      expect(prompts(children[1]!)).toEqual(["second"]);
    });
  });

  describe("send now", () => {
    /** A Pi that keeps what it is steered with, as the real one does, until `take` or `clear_queue`. */
    const steerable = (more: (c: Command, child: FakeChild) => boolean = () => false) => {
      const held: string[] = [];
      const changed = (child: FakeChild) => child.emitRecord({ type: "queue_update", steering: [...held], followUp: [] });
      const made = makeHost((child) => {
        healthy(child);
        const usual = child.onCommand!;
        child.onCommand = (c: Command) => {
          if (more(c, child)) return;
          if (c.type === "steer") {
            held.push(String(c["message"]));
            changed(child);
            child.ok(c, { disposition: "queued" });
          } else if (c.type === "clear_queue") {
            const steering = held.splice(0);
            changed(child);
            child.ok(c, { steering, followUp: [] });
          } else usual(c);
        };
      });
      const take = () => {
        const text = held.shift()!;
        changed(made.children[0]!);
        made.children[0]!.emitRecord({ type: "message_start", message: userMessage(text, 1500) });
      };
      return { ...made, held, take };
    };
    const running = async (made: ReturnType<typeof steerable>) => {
      await made.host.start();
      await made.host.prompt("first");
      await until(() => made.host.getState().run.phase === "running");
      return made;
    };
    const sent = (child: FakeChild, type: string) => child.received.filter((c) => c.type === type).map((c) => c["message"]);
    const waiting = (host: AgentHost) => host.getState().queue.map((m) => `${m.text}${m.sent ? " (sent)" : ""}`);
    const settle = (child: FakeChild, extra: Record<string, unknown> = {}) => {
      child.emitRecord({ type: "message_end", message: assistantMessage("Hello", extra) });
      child.emitRecord({ type: "agent_settled", aborted: false });
    };

    it("gives one message to Pi in its run, shows it until Pi takes it in, and never sends it again", async () => {
      const { host, children, take } = await running(steerable());
      const client = replica(host);
      host.enqueue("later");
      host.enqueue("urgent");
      await host.sendQueuedNow(host.getState().queue[1]!.id);
      await flush();
      expect(sent(children[0]!, "steer")).toEqual(["urgent"]);
      expect(waiting(host)).toEqual(["later", "urgent (sent)"]);
      // It is Pi's now: not taken out, not sent twice.
      const id = host.getState().queue[1]!.id;
      expect(() => host.unqueue(id)).toThrow(HostError);
      await expect(host.sendQueuedNow(id)).rejects.toThrow(HostError);

      take();
      await flush();
      expect(waiting(host)).toEqual(["later"]);
      expect(host.getState().timeline.filter((item) => item.kind === "user").map((item) => item.kind === "user" && item.text)).toEqual(["first", "urgent"]);
      settle(children[0]!);
      await until(() => sent(children[0]!, "prompt").length === 2);
      expect(sent(children[0]!, "prompt")).toEqual(["first", "later"]);
      expect(client.state()).toEqual(host.getState());
    });

    it("tells apart two messages with the same words", async () => {
      const { host, take } = await running(steerable());
      host.enqueue("go on");
      host.enqueue("go on");
      for (const { id } of host.getState().queue) await host.sendQueuedNow(id);
      const second = host.getState().queue[1]!.id;
      take();
      await flush();
      expect(host.getState().queue.map((m) => m.id)).toEqual([second]);
    });

    it("sends the images along", async () => {
      const { host, children } = await running(steerable());
      const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
      const { ref } = host.blobs.put(png)!;
      host.enqueue("look", [ref]);
      await host.sendQueuedNow(host.getState().queue[0]!.id);
      expect(children[0]!.received.find((c) => c.type === "steer")!["images"]).toEqual([{ type: "image", data: png.toString("base64"), mimeType: "image/png" }]);
    });

    it("puts it back in its place when Pi refuses", async () => {
      const { host } = await running(steerable((c, child) => c.type === "steer" && (child.fail(c, "no"), true)));
      host.enqueue("a");
      host.enqueue("b");
      await expect(host.sendQueuedNow(host.getState().queue[0]!.id)).rejects.toThrow("no");
      expect(waiting(host)).toEqual(["a", "b"]);
    });

    it("takes it back from Pi on Stop, so it does not go along with a later prompt", async () => {
      const { host, children, held } = await running(steerable());
      host.enqueue("urgent");
      await host.sendQueuedNow(host.getState().queue[0]!.id);
      await host.abort();
      await flush();
      expect(held).toEqual([]);
      expect(waiting(host)).toEqual(["urgent"]);
      expect(host.getState().queuePaused).toBe(true);
      expect(sent(children[0]!, "prompt")).toEqual(["first"]);
    });

    it("takes it back when the run fails, and sends it as a prompt when the run ended before Pi took it", async () => {
      const failed = await running(steerable());
      failed.host.enqueue("urgent");
      await failed.host.sendQueuedNow(failed.host.getState().queue[0]!.id);
      settle(failed.children[0]!, { stopReason: "error", errorMessage: "no credit" });
      await until(() => failed.host.getState().queuePaused);
      expect(waiting(failed.host)).toEqual(["urgent"]);
      expect(failed.held).toEqual([]);

      const ended = await running(steerable());
      ended.host.enqueue("urgent");
      await ended.host.sendQueuedNow(ended.host.getState().queue[0]!.id);
      settle(ended.children[0]!);
      await until(() => sent(ended.children[0]!, "prompt").length === 2);
      expect(sent(ended.children[0]!, "prompt")).toEqual(["first", "urgent"]);
      expect(ended.held).toEqual([]);
      expect(waiting(ended.host)).toEqual([]);
    });

    it("does not lose it when the run ends while it is on its way", async () => {
      let answer: (() => void) | undefined;
      const made = await running(
        steerable((c, child) => {
          if (c.type !== "steer" || answer) return false;
          answer = () => {
            made.held.push(String(c["message"]));
            child.emitRecord({ type: "queue_update", steering: [...made.held], followUp: [] });
            child.ok(c, { disposition: "queued" });
          };
          return true;
        }),
      );
      made.host.enqueue("urgent");
      const sending = made.host.sendQueuedNow(made.host.getState().queue[0]!.id);
      await flush();
      settle(made.children[0]!);
      await until(() => made.host.getState().run.phase === "idle");
      answer!();
      await sending;
      await until(() => sent(made.children[0]!, "prompt").length === 2);
      expect(sent(made.children[0]!, "prompt")).toEqual(["first", "urgent"]);
      expect(made.held).toEqual([]);
    });

    it("keeps it, waiting, when Pi dies before taking it in", async () => {
      const { host, children } = await running(steerable());
      host.enqueue("urgent");
      await host.sendQueuedNow(host.getState().queue[0]!.id);
      children[0]!.exit(1, null);
      await until(() => host.getState().agent.phase === "crashed");
      expect(waiting(host)).toEqual(["urgent"]);
      expect(host.getState().queuePaused).toBe(true);
    });

    it("keeps it, waiting, when Pi is restarted before taking it in", async () => {
      const { host } = await running(steerable());
      host.enqueue("urgent");
      await host.sendQueuedNow(host.getState().queue[0]!.id);
      await host.restart();
      expect(waiting(host)).toEqual(["urgent"]);
      expect(host.getState().queuePaused).toBe(true);
    });
  });

  describe("permission gate", () => {
    const ask = (id: string, payload: Record<string, unknown>) => ({
      type: "extension_ui_request",
      id,
      method: "select",
      title: `pi-desk/ask/1 ${JSON.stringify(payload)}`,
      options: ["once", "session", "deny"],
    });
    const bashAsk = { toolCallId: "c1", toolName: "bash", kind: "command", command: "npm test" };
    const responses = (child: FakeChild) => child.received.filter((c) => c.type === "extension_ui_response");

    it("refuses to become ready when Pi's permission gate does not announce itself", async () => {
      const { host, children } = makeHost((child) => {
        child.onCommand = (c) => {
          if (c.type === "get_state") child.ok(c, RPC_STATE); // answers, but no gate
          else if (c.type === "get_messages") child.ok(c, { messages: [] });
        };
      });
      await host.start();
      const status = host.getState().agent;
      expect(status).toMatchObject({ phase: "crashed", detail: expect.stringContaining("permission gate did not load") });
      await expect(host.prompt("hi")).rejects.toBeInstanceOf(HostError);
      await until(() => children[0]!.stdin.writableEnded); // the ungated Pi is shut down
    });

    it("accepts the announcement whether it comes before or after the first answers", async () => {
      const { host } = makeHost((child) => {
        child.onCommand = (c) => {
          if (c.type === "get_state") child.ok(c, RPC_STATE);
          else if (c.type === "get_messages") {
            child.ok(c, { messages: [] });
            setTimeout(() => child.announceGate(), 15);
          }
        };
      });
      await host.start();
      expect(host.getState().agent.phase).toBe("ready");
    });

    it("turns the gate's question into an open permission request, and nothing is answered yet", async () => {
      const { host, children } = makeHost();
      await host.start();
      children[0]!.emitRecord(ask("d1", bashAsk));
      await until(() => host.getState().permissions.length === 1);
      expect(host.getState().permissions).toEqual([{ requestId: "d1", ...bashAsk }]);
      await flush();
      expect(responses(children[0]!)).toEqual([]);
    });

    it("passes the user's answer to Pi and closes the question", async () => {
      const { host, children } = makeHost();
      await host.start();
      children[0]!.emitRecord(ask("d1", bashAsk));
      await until(() => host.getState().permissions.length === 1);
      host.answerPermission("d1", "once");
      await until(() => responses(children[0]!).length === 1);
      expect(responses(children[0]!)).toEqual([{ type: "extension_ui_response", id: "d1", value: "once" }]);
      expect(host.getState().permissions).toEqual([]);
    });

    it("answers a question once: a second answer, or one for an unknown question, is refused", async () => {
      const { host, children } = makeHost();
      await host.start();
      children[0]!.emitRecord(ask("d1", bashAsk));
      await until(() => host.getState().permissions.length === 1);
      host.answerPermission("d1", "deny");
      expect(() => host.answerPermission("d1", "once")).toThrow(HostError);
      expect(() => host.answerPermission("nope", "once")).toThrow(HostError);
      await flush();
      expect(responses(children[0]!)).toEqual([{ type: "extension_ui_response", id: "d1", value: "deny" }]);
    });

    it("never treats a malformed question as a permission request", async () => {
      const { host, children } = makeHost();
      await host.start();
      const bad = [
        { ...ask("b1", bashAsk), title: "pi-desk/ask/1 {not json" },
        ask("b2", { ...bashAsk, command: "" }),
        ask("b3", { ...bashAsk, kind: "everything" }),
        ask("b4", { toolName: "bash", kind: "command", command: "x" }),
        { ...ask("b5", bashAsk), title: `please ${JSON.stringify(bashAsk)}` },
      ];
      for (const record of bad) children[0]!.emitRecord(record);
      await until(() => responses(children[0]!).length === bad.length);
      expect(responses(children[0]!).every((r) => r["cancelled"] === true)).toBe(true);
      expect(host.getState().permissions).toEqual([]);
    });

    it("Stop aborts first, then withdraws open questions, so a stop is never recorded as a denial", async () => {
      const { host, children } = makeHost();
      await host.start();
      await host.prompt("go");
      children[0]!.emitRecord(ask("d1", bashAsk));
      await until(() => host.getState().permissions.length === 1);
      await host.abort();
      await until(() => responses(children[0]!).length === 1); // written after the abort, so it may still be in the pipe
      const sent = children[0]!.received.map((c) => c.type);
      expect(sent.indexOf("abort")).toBeGreaterThan(-1);
      expect(sent.indexOf("abort")).toBeLessThan(sent.indexOf("extension_ui_response"));
      expect(responses(children[0]!)).toEqual([{ type: "extension_ui_response", id: "d1", cancelled: true }]);
      expect(host.getState().permissions).toEqual([]);
    });

    it("drops open questions when Pi dies: there is nobody left to answer to", async () => {
      const { host, children } = makeHost();
      await host.start();
      children[0]!.emitRecord(ask("d1", bashAsk));
      await until(() => host.getState().permissions.length === 1);
      children[0]!.exit(1, null);
      await until(() => host.getState().agent.phase === "crashed");
      expect(host.getState().permissions).toEqual([]);
      expect(() => host.answerPermission("d1", "once")).toThrow(HostError);
    });

    it("records the gate's decision on the tool run", async () => {
      const { host, children } = makeHost();
      await host.start();
      children[0]!.emitRecord({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "npm test" } });
      children[0]!.emitRecord({
        type: "extension_ui_request",
        id: "s1",
        method: "setStatus",
        statusKey: "pi-desk/decision",
        statusText: 'pi-desk/decision/1 {"toolCallId":"c1","decision":"auto"}',
      });
      children[0]!.emitRecord({ type: "extension_ui_request", id: "s2", method: "setStatus", statusKey: "pi-desk/decision", statusText: "garbage" });
      children[0]!.emitRecord({ type: "extension_ui_request", id: "s3", method: "setStatus", statusKey: "other", statusText: "x" });
      await until(() => host.getState().tools["c1"]?.permission !== undefined);
      expect(host.getState().tools["c1"]).toMatchObject({ status: "running", permission: "auto" });
    });
  });
});
