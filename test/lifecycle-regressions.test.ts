/**
 * Lifecycle, concurrency and state consistency of the server: regression tests.
 *
 * Each of these was a fault once: two Pi processes on one session file, a Pi left running after the server
 * quit, messages or receipts lost when a thread was put to sleep, and so on. Each test states what is right.
 * No real Pi, no fixed port, no network: hosts run the scripted stand-in from `helpers/fake-child.ts`.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFolderList } from "../src/pi-extension/folder-list.ts";
import { AgentHost } from "../src/server/agent-host.ts";
import { BlobStore } from "../src/server/blob-store.ts";
import { OutcomeStore } from "../src/server/outcome-store.ts";
import { ThreadHub } from "../src/server/thread-hub.ts";
import type { HostSpec, ReaderLike } from "../src/server/thread-hub.ts";
import { createJsonlFramer } from "../src/server/transport/jsonl.ts";
import { WorkspaceStore } from "../src/server/workspace-store.ts";
import { MODEL_CHANGED_STATUS } from "../src/shared/model-fallback.ts";
import { userMessage } from "./helpers/events.ts";
import { fakeSpawner, flush, until } from "./helpers/fake-child.ts";
import type { Command, FakeChild } from "./helpers/fake-child.ts";

let base: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "pi-desk-lifecycle-")));
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});
const dir = (...parts: string[]): string => {
  const path = join(base, ...parts);
  mkdirSync(path, { recursive: true });
  return path;
};

const RPC_STATE = { thinkingLevel: "off", isStreaming: false, sessionFile: "/sessions/s1.jsonl", sessionId: "s1", model: { id: "m", name: "Model", provider: "p", contextWindow: 200000 } };

/** A Pi that answers, and starts a run for each prompt. */
function healthy(child: FakeChild, state: Record<string, unknown> = RPC_STATE): void {
  child.onCommand = (c: Command) => {
    if (c.type === "get_state") {
      child.announceGate();
      child.ok(c, state);
    } else if (c.type === "get_messages") child.ok(c, { messages: [] });
    else if (c.type === "get_session_stats") child.ok(c, { tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 }, cost: 0 });
    else if (c.type === "prompt") {
      child.ok(c, { disposition: "started" });
      child.emitRecord({ type: "agent_start" });
      child.emitRecord({ type: "message_start", message: userMessage(String(c["message"])) });
      child.emitRecord({ type: "message_end", message: userMessage(String(c["message"])) });
    } else child.ok(c);
  };
}

/** Which children are alive, and how many were alive at once at most. */
function census() {
  const alive = new Set<FakeChild>();
  let most = 0;
  const watch = (child: FakeChild) => {
    alive.add(child);
    most = Math.max(most, alive.size);
    child.on("exit", () => alive.delete(child));
  };
  return { watch, alive, most: () => most };
}

// ---- AgentHost: one Pi at a time ----------------------------------------------------

describe("AgentHost: one Pi at a time, and none left behind", () => {
  function make(configure: (child: FakeChild, index: number) => void, grace = 150, more: { maxRecordChars?: number } = {}) {
    const seen = census();
    const spawner = fakeSpawner((child, index) => {
      seen.watch(child);
      configure(child, index);
    });
    const host = new AgentHost({ projectDir: "/project", spawn: spawner.spawn, startupTimeoutMs: 60, gateTimeoutMs: 60, shutdownGraceMs: grace, ...more, launch: (resume) => ({ command: "pi", args: resume ? ["--session", resume] : [], env: {} }) });
    return { host, seen, ...spawner };
  }

  it("starts one new Pi, after the old one is gone, when Restart is pressed twice", async () => {
    // The first Pi is slow to go (it is stuck, which is why Restart was pressed): it leaves only when killed.
    const { host, seen, children } = make((child, index) => {
      healthy(child);
      if (index === 0) child.exitOnStdinEnd = false;
    });
    await host.start();
    const first = host.restart();
    const second = host.restart(); // the button again, or a second window
    expect(host.getState().agent.phase).toBe("starting"); // shown while the old Pi is still leaving
    await Promise.all([first, second]);
    expect(host.getState().agent.phase).toBe("ready");
    expect(children.length).toBe(2);
    // Two Pi processes must never be alive at once for one session.
    expect(seen.most()).toBe(1);
    await host.stop();
  });

  it("waits for a Pi that hung at start-up to be gone before Restart starts another", async () => {
    const { host, seen } = make((child, index) => {
      if (index === 0) {
        child.exitOnStdinEnd = false; // hung: answers nothing, leaves only when killed
        return;
      }
      healthy(child);
    });
    await host.start();
    expect(host.getState().agent.phase).toBe("crashed");
    await host.restart(); // what the page offers after "Pi did not start"
    expect(host.getState().agent.phase).toBe("ready");
    expect(seen.most()).toBe(1);
    await host.stop();
    await until(() => seen.alive.size === 0);
  });

  it("resolves stop() only when every Pi it started is gone, also one that hung at start-up", async () => {
    const { host, seen } = make((child) => {
      child.exitOnStdinEnd = false;
      child.dieOn = ["SIGKILL"]; // hung for good
    });
    await host.start(); // times out: "Pi did not start", and the host lets go of the process
    expect(host.getState().agent.phase).toBe("crashed");
    await host.stop(); // main.ts calls process.exit(0) right after this
    expect(seen.alive.size).toBe(0);
    await until(() => seen.alive.size === 0); // (let the escalation finish, whatever the verdict)
  });

  it("starts nothing after stop(), not even for a Restart that was waiting for the old Pi", async () => {
    const { host, seen, children } = make((child, index) => {
      healthy(child);
      if (index === 0) child.exitOnStdinEnd = false;
    });
    await host.start();
    const restarting = host.restart();
    await host.stop(); // the thread is put to sleep, or the server shuts down
    const phaseAfterStop = host.getState().agent.phase;
    await restarting;
    await flush();
    expect(phaseAfterStop).toBe("stopped");
    expect(children.length).toBe(1); // nothing may be started by a host that was stopped
    expect(host.getState().agent.phase).toBe("stopped");
    await host.stop();
    await until(() => seen.alive.size === 0);
    await host.start(); // nor when asked outright
    await host.restart();
    expect(children.length).toBe(1);
    expect(host.getState().agent.phase).toBe("stopped");
  });

  it("ignores an old Pi's late answer about its session: it cannot make a Pi that is starting look ready", async () => {
    let held: Command | null = null;
    const { host, seen, children } = make((child, index) => {
      healthy(child);
      if (index !== 0) return;
      child.exitOnStdinEnd = false; // slow to leave, so it can still answer after Restart
      const answer = child.onCommand;
      let asked = 0;
      child.onCommand = (c) => {
        if (c.type === "get_state" && ++asked > 1) held = c; // the answer about a changed model comes late
        else answer(c);
      };
    });
    await host.start();
    children[0]!.emitRecord({ type: "extension_ui_request", id: "m1", method: "setStatus", statusKey: MODEL_CHANGED_STATUS, statusText: "changed" });
    await until(() => held !== null);
    const restarting = host.restart();
    children[0]!.ok(held!, { ...RPC_STATE, model: { id: "old", name: "Old", provider: "p", contextWindow: 1 } });
    await flush();
    expect(host.getState().agent.phase).toBe("starting");
    await restarting;
    expect(host.getState().agent.phase).toBe("ready");
    expect(host.getState().session?.model?.id).toBe("m");
    await host.stop();
    expect(seen.alive.size).toBe(0);
  });

  it("says that the conversation is too large, not only that Pi did not start, when Pi's answer was too large to read", async () => {
    const { host } = make(
      (child) => {
        child.onCommand = (c) => {
          if (c.type === "get_state") {
            child.announceGate();
            child.ok(c, RPC_STATE);
          } else if (c.type === "get_messages") {
            child.emitRaw("x".repeat(5000)); // the whole history is one record, and this one is past the limit
            child.emitRaw("\n");
          }
        };
      },
      20,
      { maxRecordChars: 2000 },
    );
    await host.start();
    const status = host.getState().agent;
    expect(status.phase).toBe("crashed");
    expect(status.phase === "crashed" ? status.detail : "").toMatch(/^Pi did not start: Pi sent a record larger than Pi Desk reads in one piece/);
    await host.stop();
  });
});

// ---- ThreadHub ---------------------------------------------------------------------

interface Rig {
  hub: ThreadHub;
  children: FakeChild[];
  calls: Array<{ args: readonly string[] }>;
  stateDir: string;
  foldersDir: string;
  alive: Set<FakeChild>;
  specs: HostSpec[];
  /** What each thread's reader is told to keep closed. */
  readerSealed: Array<() => readonly string[]>;
  /** How often a gate's list was written (each writing asks for the sealed places). */
  gateWrites: () => number;
}

function rig(options: { maxLive?: number; grace?: number; name?: string; configure?: (child: FakeChild, index: number) => void } = {}): Rig {
  const specs: HostSpec[] = [];
  const readerSealed: Array<() => readonly string[]> = [];
  let gateWrites = 0;
  const seen = census();
  const name = options.name ?? "a";
  const spawner = fakeSpawner((child, index) => {
    seen.watch(child);
    const resumed = () => spawner.calls[index]?.args.find((arg) => arg.endsWith(".jsonl"));
    healthy(child);
    const answer = child.onCommand;
    child.onCommand = (c) => {
      if (c.type === "get_state") {
        child.announceGate();
        const file = resumed();
        child.ok(c, { ...RPC_STATE, sessionId: file ? file.replace(/^.*\/|\.jsonl$/g, "") : `${name}${index}`, sessionFile: file ?? `/sessions/${name}${index}.jsonl` });
      } else answer(c);
    };
    options.configure?.(child, index);
  });
  const stateDir = dir("state");
  const foldersDir = dir(`private-${name}`);
  const blobs = new BlobStore();
  const hub = new ThreadHub({
    store: new WorkspaceStore(join(stateDir, "workspaces.json")),
    kbRoot: dir("kb"),
    stateDir,
    conversationsDir: join(stateDir, "conversations"),
    foldersDir,
    folderDialog: false,
    ...(options.maxLive !== undefined ? { maxLive: options.maxLive } : {}),
    graceAfterLeavingMs: options.grace ?? 0,
    listSessions: async () => [],
    makeReader: (_dir, sealed) => {
      readerSealed.push(sealed);
      return { setFolders: () => undefined, stop: async () => undefined } as unknown as ReaderLike;
    },
    makeHost: (spec) => {
      specs.push(spec);
      return new AgentHost({
        projectDir: spec.projectDir,
        threadTool: spec.threadTool,
        blobs,
        noFolder: spec.noFolder,
        foldersFile: spec.foldersFile,
        folderStore: spec.folderStore,
        readOnlyFolders: spec.readOnlyFolders,
        sealedFolders: () => {
          gateWrites++;
          return spec.sealedFolders();
        },
        onFolders: spec.onFolders,
        memory: spec.memory,
        spawn: spawner.spawn,
        startupTimeoutMs: 500,
        gateTimeoutMs: 200,
        shutdownGraceMs: 20,
        launch: (resume) => {
          const file = resume ?? spec.sessionFile();
          return { command: "pi", args: file ? ["--session", file] : [], env: {} };
        },
      });
    },
  });
  return { hub, children: spawner.children, calls: spawner.calls, stateDir, foldersDir, alive: seen.alive, specs, readerSealed, gateWrites: () => gateWrites };
}

const activity = (r: Rig, id: string) => r.hub.state().threads.find((t) => t.id === id)?.activity;
const ready = (r: Rig, id: string) => until(() => activity(r, id) === "idle");

describe("ThreadHub: putting a thread to sleep", () => {
  it("does not put a thread to sleep while messages wait in its queue: they are kept by its Pi's host only", async () => {
    const r = rig({ maxLive: 1 });
    const project = dir("app");
    const a = await r.hub.init({ projectDir: project, noFolder: false, fresh: false });
    const b = await r.hub.createThread({ workspaceId: "app", title: "Other", folders: [{ path: project, access: "write" }] });
    const host = r.hub.enter(a);
    await ready(r, a);
    await host.send("first");
    await until(() => activity(r, a) === "working");
    await host.send("second, written while Pi worked"); // kept in the queue
    expect(host.getState().queue.map((m) => m.text)).toEqual(["second, written while Pi worked"]);
    r.children[0]!.emitRecord({ type: "agent_settled", aborted: true }); // Stop: the queue now waits for the user
    await until(() => activity(r, a) === "idle");
    expect(host.getState().queuePaused).toBe(true);

    // The user looks at another thread. More are running than may, and this one is idle and unwatched,
    // but stopping its Pi would lose the message: it stays.
    r.hub.leave(a);
    r.hub.enter(b);
    await ready(r, b);
    expect(r.hub.hostOf(a) === host).toBe(true);
    expect(r.alive.has(r.children[0]!)).toBe(true);
    r.hub.leave(b);

    // Back again: the message that was waiting is still waiting.
    const back = r.hub.enter(a);
    expect(back.getState().queue.map((m) => m.text)).toEqual(["second, written while Pi worked"]);

    // Once nothing waits in it, it is put to sleep like any other idle thread.
    back.unqueue(back.getState().queue[0]!.id);
    r.hub.leave(a);
    await until(() => {
      try {
        r.hub.enter(b);
        return true;
      } catch {
        return false; // b's old Pi is still stopping
      }
    });
    await until(() => activity(r, a) === "asleep" && !r.alive.has(r.children[0]!));
    await r.hub.stop();
  });

  it("does not put a thread to sleep while a prompt is on its way to Pi", async () => {
    let holdPrompts = false;
    const r = rig({
      maxLive: 1,
      grace: 30,
      configure: (child) => {
        const answer = child.onCommand;
        child.onCommand = (c) => {
          if (c.type === "prompt" && holdPrompts) return; // Pi is slow to take it (large images, a busy machine)
          answer(c);
        };
      },
    });
    const project = dir("app");
    const a = await r.hub.init({ projectDir: project, noFolder: false, fresh: false });
    const b = await r.hub.createThread({ workspaceId: "app", title: "Other", folders: [{ path: project, access: "write" }] });
    const host = r.hub.enter(a);
    await ready(r, a);
    holdPrompts = true;
    const sent = host.send("do the work").catch((err: unknown) => err);
    await flush();
    r.hub.leave(a);
    await new Promise((resolve) => setTimeout(resolve, 50)); // longer than the grace after leaving
    r.hub.enter(b);
    await flush();
    // A prompt is on its way to Pi: the thread is not idle, and its Pi must not be stopped.
    expect(r.hub.hostOf(a) === host).toBe(true);
    expect(r.alive.has(r.children[0]!)).toBe(true);
    await r.hub.stop();
    await sent;
  });

  it("closes the receipt of a run cut short by shutdown as interrupted", async () => {
    const r = rig();
    const project = dir("app");
    const a = await r.hub.init({ projectDir: project, noFolder: false, fresh: false });
    const host = r.hub.enter(a);
    await ready(r, a);
    await host.send("a long job");
    await until(() => activity(r, a) === "working");
    const outcomes = new OutcomeStore(join(r.stateDir, "outcomes"));
    expect(outcomes.read(a).receipts.map((receipt) => receipt.result)).toEqual(["running"]);
    expect(r.hub.outcome(a).own.receipts.map((receipt) => receipt.result)).toEqual(["running"]); // it is running: reading does not close it
    await r.hub.stop(); // Quit while Pi works
    // No Pi is running any more, so no receipt may claim a run is going on: it could then never be reviewed or scored.
    const [receipt] = outcomes.read(a).receipts;
    expect(receipt).toMatchObject({ result: "interrupted" });
    expect(receipt?.ended).not.toBeNull();
  });

  it("closes a receipt a killed server left 'running' when the thread's record is next read", async () => {
    const r = rig();
    const a = await r.hub.init({ projectDir: dir("app"), noFolder: false, fresh: false });
    // What a server that was killed mid-run leaves behind.
    const outcomes = new OutcomeStore(join(r.stateDir, "outcomes"));
    outcomes.mutate(a, (record) => void record.receipts.push({ id: "r1", started: "2026-01-01T00:00:00.000Z", ended: null, elapsedMs: null, model: "p/m", thinking: "off", tokens: null, estimatedCost: null, permissions: 0, retries: 0, failedTools: 0, result: "running", feedback: "unreviewed", note: "" }));
    expect(r.hub.outcome(a).own.receipts.map((receipt) => receipt.result)).toEqual(["interrupted"]);
    expect(outcomes.read(a).receipts.map((receipt) => receipt.result)).toEqual(["interrupted"]);
    r.hub.editOutcome(a, { op: "feedback", receiptId: "r1", feedback: "rework", note: "cut short" }); // it can be reviewed now
    expect(outcomes.read(a).receipts[0]).toMatchObject({ feedback: "rework" });
    await r.hub.stop();
  });

  it("gives a thread no page has shown yet the same grace as one a page just left", async () => {
    // A thread made by the thread tool is started before any page shows it.
    const r = rig({ maxLive: 1, grace: 60_000 });
    const project = dir("app");
    const a = await r.hub.init({ projectDir: project, noFolder: false, fresh: false });
    r.hub.enter(a);
    await ready(r, a);
    // No page follows the handoff; one shows the source thread again instead, which looks for threads to stop.
    r.hub.onNavigate(() => void r.hub.enter(a));
    const result = (await r.hub.runThreadTool(a, { action: "start", project: "app", title: "Handoff", open: true })) as { threadId: string; opened: boolean; warning?: string };
    expect(result.warning).toBeUndefined();
    expect(result.opened).toBe(false);
    expect(r.hub.hostOf(result.threadId)).toBeDefined();
    await r.hub.stop();
  });
});

describe("ThreadHub: two servers on one list of threads", () => {
  const locks = (r: Rig) => (existsSync(join(r.stateDir, "thread-locks")) ? readdirSync(join(r.stateDir, "thread-locks")) : []);

  it("lets only one Pi Desk server have a thread open: the second neither reopens it nor starts a Pi on its session file", async () => {
    const first = rig({ name: "a" });
    const id = await first.hub.init({ projectDir: join(base, "state", "conversations"), noFolder: true, fresh: false });
    first.hub.enter(id);
    await ready(first, id);
    expect(first.calls).toHaveLength(1);
    const session = first.hub.hostOf(id)?.getState().session?.sessionFile;

    // `pi-desk` started once more (main.ts takes a free port for it). It reads the same workspaces.json, where
    // "the thread a window showed last" is the one the first server has open: it opens on another.
    const second = rig({ name: "b" });
    const other = await second.hub.init({ projectDir: join(base, "state", "conversations"), noFolder: true, fresh: false });
    expect(other).not.toBe(id);
    // Asked for by name, the thread is refused, in words, and no Pi is started.
    expect(() => second.hub.enter(id)).toThrow("This thread is open in another Pi Desk window.");
    expect(second.hub.hostOf(id)).toBeUndefined();
    expect(second.calls).toHaveLength(0);
    // Nor may it be archived or deleted (with its session file) under the first server's Pi.
    await expect(second.hub.archiveThread(id)).rejects.toThrow(/open in another Pi Desk window/);
    await expect(second.hub.deleteThread(id)).rejects.toThrow(/open in another Pi Desk window/);
    expect(first.hub.state().threads.some((t) => t.id === id)).toBe(true);

    // The first server lets go when its Pi is gone; then the second may open the thread, on the same session.
    await first.hub.stop();
    expect(first.alive.size).toBe(0);
    second.hub.enter(id);
    await ready(second, id);
    expect(second.hub.hostOf(id)?.getState().session?.sessionFile).toBe(session);
    await second.hub.stop();
    expect(locks(second)).toEqual([]);
  });

  it("does not forget a project while another server has one of its threads open", async () => {
    const first = rig({ name: "a" });
    const id = await first.hub.init({ projectDir: dir("app"), noFolder: false, fresh: false });
    first.hub.enter(id);
    await ready(first, id);
    const second = rig({ name: "b" });
    expect(() => second.hub.removeWorkspace("app")).toThrow(/open in another Pi Desk window/);
    await first.hub.stop();
    second.hub.removeWorkspace("app");
    expect(second.hub.state().workspaces).toEqual([]);
    await second.hub.stop();
  });

  it("takes over the mark of a server that is gone, and lets go of its own when the thread is put to sleep", async () => {
    const r = rig({ maxLive: 1 });
    const project = dir("app");
    const a = await r.hub.init({ projectDir: project, noFolder: false, fresh: false });
    const b = await r.hub.createThread({ workspaceId: "app", title: "Other", folders: [{ path: project, access: "write" }] });
    // Left by a server that crashed: no process has this id.
    mkdirSync(join(r.stateDir, "thread-locks"), { recursive: true });
    writeFileSync(join(r.stateDir, "thread-locks", `${a}.lock`), JSON.stringify({ pid: 2147483646, owner: "gone" }));
    r.hub.enter(a);
    await ready(r, a);
    expect(JSON.parse(readFileSync(join(r.stateDir, "thread-locks", `${a}.lock`), "utf8"))).toMatchObject({ pid: process.pid });
    r.hub.leave(a);
    r.hub.enter(b);
    await until(() => activity(r, a) === "asleep" && !r.alive.has(r.children[0]!));
    await until(() => !locks(r).includes(`${a}.lock`));
    expect(locks(r)).toEqual([`${b}.lock`]);
    await r.hub.stop();
    expect(locks(r)).toEqual([]);
  });
});

describe("ThreadHub: the header's folders and the gate's", () => {
  it("refuses a folder too many in words, so the header never lists one the gate was not told about", async () => {
    const r = rig();
    const project = dir("app");
    const a = await r.hub.init({ projectDir: project, noFolder: false, fresh: false });
    const host = r.hub.enter(a);
    await ready(r, a);
    r.hub.prepareForPrompt(a); // the thread gets its work folder, and with it the project's notes folder
    // The gate reads 16 folders in all, and two of them are the thread's in the knowledge base.
    let granted = 0;
    let refusal = "";
    for (let n = 1; n <= 16 && refusal === ""; n++) {
      try {
        r.hub.grantFolder(a, dir(`lib-${n}`), "write");
        granted++;
      } catch (err) {
        refusal = (err as Error).message;
      }
    }
    expect(granted).toBe(14);
    expect(refusal).toBe("A thread can have at most 14 added folders. Remove one under Folders in play first.");
    expect(() => host.addFolder(dir("lib-late"))).toThrow(/at most/); // nor by answering the gate's own question
    r.hub.prepareForPrompt(a);
    const shown = r.hub.state().threads.find((t) => t.id === a)!.folders.filter((f) => f.role !== "primary").map((f) => f.path);
    expect(shown).toHaveLength(16);
    const sessionId = host.getState().session!.sessionId;
    const gate = readFolderList(join(r.foldersDir, `${a}.json`), sessionId, join(base, "no-such-home"));
    expect(shown.filter((path) => !gate.folders.includes(path))).toEqual([]);
    expect(shown.filter((path) => !host.getState().folders.includes(path))).toEqual([]);
    await r.hub.stop();
  });

  it("names the knowledge base's traces folders, by any spelling, as closed: to the gate and to the reader", async () => {
    const r = rig();
    const a = await r.hub.init({ projectDir: dir("app"), noFolder: false, fresh: false });
    const notes = dir("kb", "projects", "app");
    r.hub.enter(a);
    await ready(r, a);
    expect(r.specs[0]!.sealedFolders()).toEqual([]);
    // A traces folder that appears later is told to the gate before the next prompt, once.
    const traces = dir("kb", "projects", "app", "Traces");
    const before = r.gateWrites();
    r.hub.prepareForPrompt(a);
    expect(r.gateWrites()).toBeGreaterThan(before);
    expect(r.specs[0]!.sealedFolders()).toEqual([traces]);
    expect(r.readerSealed[0]!()).toEqual([traces]);
    expect(r.hub.state().threads.find((t) => t.id === a)!.folders.map((f) => f.path)).toContain(notes); // the notes themselves stay open
    const told = r.gateWrites();
    r.hub.syncFolders(a);
    expect(r.gateWrites()).toBe(told); // nothing changed: nothing is written again
    await r.hub.stop();
  });
});

describe("ThreadHub: wording", () => {
  it("says project, the product's word, in what the user is told", async () => {
    const r = rig();
    await r.hub.init({ projectDir: dir("app"), noFolder: false, fresh: false });
    expect(() => r.hub.createWorkspace("  ")).toThrow("A project needs a name.");
    expect(() => r.hub.renameWorkspace("gone", "x")).toThrow("That project is not in the list any more.");
    expect(() => r.hub.addWorkspaceFolder("gone", dir("x"))).toThrow("That project is not in the list any more.");
    await expect(r.hub.folderFacts(dir("y"))).rejects.toThrow("That folder is not in a project.");
    await expect(r.hub.createThread({ workspaceId: "app", title: "t", folders: [{ path: dir("z"), access: "write" }] })).rejects.toThrow(/is not one of the project's folders\.$/);
    await r.hub.stop();
  });
});

// ---- the list of threads on disk ---------------------------------------------------

describe("WorkspaceStore: a file that is there but cannot be read", () => {
  it("is an error, and is left alone: only a missing file is an empty list", () => {
    const file = join(dir("store"), "workspaces.json");
    const store = new WorkspaceStore(file);
    expect(store.read()).toEqual({ workspaces: [], threads: [] }); // no file
    mkdirSync(file); // reading it fails, and not because it is missing
    expect(() => store.read()).toThrow();
    expect(() => store.mutate((data) => void data.workspaces.push({ id: "w", name: "W", folders: [], kbProject: "w" }))).toThrow();
    expect(statSync(file).isDirectory()).toBe(true);
    expect(readdirSync(dirname(file))).toEqual(["workspaces.json"]); // nothing written beside it, nothing moved aside
  });

  it("does not empty a running hub's list: it goes on with the list as last read", async () => {
    const r = rig();
    const a = await r.hub.init({ projectDir: dir("app"), noFolder: false, fresh: false });
    const file = join(r.stateDir, "workspaces.json");
    rmSync(file);
    mkdirSync(file);
    const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      r.hub.renameThread(a, "Still here"); // cannot be saved; holds for as long as the server runs
      expect(r.hub.createWorkspace("Second")).toBe("second"); // reads the list again first
      expect(r.hub.state().threads.map((t) => t.title)).toEqual(["Still here"]);
      expect(r.hub.state().workspaces.map((w) => w.id)).toEqual(["app", "second"]);
      expect(said).toHaveBeenCalled(); // and it is written down, not passed over
    } finally {
      said.mockRestore();
    }
    await r.hub.stop();
  });
});

// ---- framing of Pi's output ----------------------------------------------------------

describe("JSONL framing: a long line that arrives in many chunks", () => {
  it("searches each chunk once, so the work grows with the line and not with its square", () => {
    const lines: string[] = [];
    const framer = createJsonlFramer({ onLine: (line) => lines.push(line) });
    const chunk = "abcdefgh".repeat(512); // 4 KB
    const chunks = 1024; // a 4 MB line: a whole history with its images is one record
    // Count the characters searched for a line end.
    const indexOf = String.prototype.indexOf;
    let searched = 0;
    String.prototype.indexOf = function (this: string, search: string, from?: number): number {
      if (search === "\n") searched += this.length - (from ?? 0);
      return indexOf.call(this, search, from);
    };
    try {
      for (let n = 0; n < chunks; n++) framer.push(chunk);
      framer.push("tail\r\nnext");
      framer.push(" line\n");
    } finally {
      String.prototype.indexOf = indexOf;
    }
    const total = chunk.length * chunks;
    expect(lines).toHaveLength(2);
    expect(lines[0]!.length).toBe(total + "tail".length);
    expect(lines[0]!.startsWith(chunk) && lines[0]!.endsWith("abcdefghtail")).toBe(true);
    expect(lines[1]).toBe("next line");
    expect(searched).toBeLessThan(2 * total); // searching what is already held again would be about 500 times that
    expect(framer.end()).toBe("");
  });

  it("still drops a line past the limit, whole, and reads on after it", () => {
    const lines: string[] = [];
    const dropped: number[] = [];
    const framer = createJsonlFramer({ onLine: (line) => lines.push(line), onOverflow: (chars) => dropped.push(chars), maxLineChars: 10 });
    for (const part of ["one\ntw", "o\n0123", "456789", "abc", "def\nthree", "\nrest"]) framer.push(part);
    expect(lines).toEqual(["one", "two", "three"]);
    expect(dropped).toEqual([16]);
    expect(framer.end()).toBe("rest");
  });
});
