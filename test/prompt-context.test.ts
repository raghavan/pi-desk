/**
 * What Pi is told with a prompt (added folders, the thread's memory) reaches it as a context message from the
 * gate's `before_agent_start` hook, not as text put in front of what was typed. These tests cover the hand-over
 * (server → file → hook), the prompt reaching Pi untouched, the labels on the page, and the credentials an
 * unasked offline command no longer gets.
 */
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { contextFileFor, createContextHook, readPromptContext, writePromptContext } from "../src/pi-extension/prompt-context.ts";
import { looksLikeSecret, withoutSecrets } from "../src/pi-extension/sandbox.ts";
import { AgentHost } from "../src/server/agent-host.ts";
import { CONTEXT_MESSAGE_TYPE, formatFolderNote, parsePromptNotes } from "../src/shared/folders.ts";
import { appReducer } from "../src/shared/state/app-reducer.ts";
import { initialAppState } from "../src/shared/state/app-state.ts";
import type { AppState, UserItem } from "../src/shared/state/app-state.ts";
import { fakeSpawner } from "./helpers/fake-child.ts";
import type { Command, FakeChild } from "./helpers/fake-child.ts";

let base: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "pi-desk-context-"));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("the note file and the hook", () => {
  it("lives beside the folder list, in the folder no tool may touch", () => {
    expect(contextFileFor("/private/t1.json")).toBe("/private/t1.context.json");
  });

  it("hands each note over once, only for its own session, and only with a prompt", () => {
    const file = join(base, "t1.context.json");
    const hook = createContextHook(() => file);
    const ctx = { sessionManager: { getSessionId: () => "s1" } };
    expect(hook({ messageType: "user" }, ctx)).toBeUndefined(); // no file yet

    writePromptContext(file, "s1", "[Folders added to this conversation: \"/w\". Files in them need their full path.]");
    expect(hook({ messageType: "custom" }, ctx)).toBeUndefined(); // a run not started by a prompt
    expect(hook({ messageType: "user" }, ctx)).toEqual({ message: { customType: CONTEXT_MESSAGE_TYPE, content: expect.stringContaining("/w"), display: true } });
    expect(hook({ messageType: "user" }, ctx)).toBeUndefined(); // the same note is not given twice

    writePromptContext(file, "s2", "for another session");
    expect(hook({ messageType: "user" }, ctx)).toBeUndefined();
    writePromptContext(file, "s1", "");
    expect(hook({ messageType: "user" }, ctx)).toBeUndefined(); // nothing to say
    expect(readPromptContext(join(base, "missing.json"), "s1")).toBeNull();
  });
});

describe("the agent host", () => {
  const sessionId = "s1";
  function host() {
    const spawner = fakeSpawner((child: FakeChild) => {
      child.onCommand = (c: Command) => {
        if (c.type === "get_state") {
          child.announceGate();
          child.ok(c, { sessionId, thinkingLevel: "off", isStreaming: false });
        } else if (c.type === "get_messages") child.ok(c, { messages: [] });
        else if (c.type === "prompt") child.ok(c, { disposition: "started" });
        else child.ok(c);
      };
    });
    const foldersFile = join(base, "private", "t1.json");
    const other = join(base, "other");
    mkdirSync(other, { recursive: true });
    mkdirSync(join(base, "project"), { recursive: true });
    const agent = new AgentHost({
      projectDir: join(base, "project"),
      spawn: spawner.spawn,
      launch: () => ({ command: "pi", args: [], env: {} }),
      shutdownGraceMs: 20,
      startupTimeoutMs: 200,
      gateTimeoutMs: 100,
      foldersFile,
    });
    return { agent, spawner, foldersFile, other };
  }

  it("sends what was typed exactly as typed, so /skill: and /template still work, and leaves the note for the gate", async () => {
    const { agent, spawner, foldersFile, other } = host();
    await agent.start();
    agent.addFolder(other);
    await agent.prompt("/skill:review look at this");
    const sent = spawner.children[0]!.received.filter((c) => c.type === "prompt").map((c) => c["message"]);
    expect(sent).toEqual(["/skill:review look at this"]);
    const note = readPromptContext(contextFileFor(foldersFile), sessionId)!.text;
    expect(parsePromptNotes(note).folders).toEqual(agent.getState().folders); // the same note as before, now beside the prompt

    await agent.prompt("again");
    expect(readPromptContext(contextFileFor(foldersFile), sessionId)!.text).toBe(""); // told once
    await agent.stop();
  });
});

describe("the page", () => {
  const user = (text: string, ts: number) => ({ role: "user", content: [{ type: "text", text }], timestamp: ts });
  const context = (text: string) => ({ role: "custom", customType: CONTEXT_MESSAGE_TYPE, content: text, display: true, timestamp: 2 });
  const note = formatFolderNote(["/w/lib"], "");
  const reduce = (state: AppState, event: unknown) => appReducer(state, { type: "pi_event", event: event as never });
  const users = (state: AppState) => state.timeline.filter((item): item is UserItem => item.kind === "user");

  it("draws the note as labels on the prompt it came with, live", () => {
    let state = initialAppState({ cwd: "/p" });
    state = reduce(state, { type: "message_start", message: user("what is in lib?", 1) });
    state = reduce(state, { type: "message_end", message: user("what is in lib?", 1) });
    state = reduce(state, { type: "message_start", message: context(note) });
    state = reduce(state, { type: "message_end", message: context(note) });
    expect(users(state)).toHaveLength(1);
    expect(users(state)[0]).toMatchObject({ text: "what is in lib?", note });
    expect(state.timeline).toHaveLength(1); // not a message of its own
  });

  it("and when the conversation is loaded again; other custom messages change nothing", () => {
    const state = appReducer(initialAppState({ cwd: "/p" }), {
      type: "history_loaded",
      isStreaming: false,
      messages: [user("first", 1), context(note), { role: "custom", customType: "someone-else", content: "x", display: true, timestamp: 3 }, user("second", 4)] as never,
    });
    expect(users(state).map((u) => [u.text, u.note])).toEqual([
      ["first", note],
      ["second", undefined],
    ]);
  });
});

describe("credentials and commands nobody was asked about", () => {
  it("knows a credential by its name, and leaves local helpers alone", () => {
    for (const name of ["ANTHROPIC_API_KEY", "AWS_SECRET_ACCESS_KEY", "AWS_ACCESS_KEY_ID", "GITHUB_TOKEN", "NPM_TOKEN", "DB_PASSWORD", "GOOGLE_APPLICATION_CREDENTIALS", "HF_TOKEN"]) {
      expect(looksLikeSecret(name), name).toBe(true);
    }
    // The way to an agent that signs for the user is a login too, whatever it is called.
    for (const name of ["SSH_AUTH_SOCK", "GPG_AGENT_INFO"]) expect(looksLikeSecret(name), name).toBe(true);
    // PGPASSWORD is one word and kept: a database on localhost, which such a command may reach, can need it.
    for (const name of ["PATH", "HOME", "GPG_TTY", "TOKENIZERS_PARALLELISM", "KEYCHAIN_PATH", "PWD", "LANG", "PGPASSWORD"]) {
      expect(looksLikeSecret(name), name).toBe(false);
    }
  });

  it("gives such a command the same environment less the credentials", () => {
    expect(withoutSecrets({ PATH: "/bin", HOME: "/h", OPENAI_API_KEY: "sk", GITHUB_TOKEN: "gh" })).toEqual({ PATH: "/bin", HOME: "/h" });
  });
});
