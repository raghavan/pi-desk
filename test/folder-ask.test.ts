/**
 * Asking to add a folder: a file tool reaches outside the conversation's
 * folders, and instead of a silent refusal the user is asked whether to add
 * the folder that holds the path. What the policy offers, how the gate asks
 * and checks again, what the server does with the answer, and how the
 * question reads.
 */
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { readFolderList, writeFolderList } from "../src/pi-extension/folder-list.ts";
import { createGate } from "../src/pi-extension/permission-gate.ts";
import type { GateContext } from "../src/pi-extension/permission-gate.ts";
import { NO_SETTINGS } from "../src/pi-extension/permission-settings.ts";
import { evaluate } from "../src/pi-extension/policy.ts";
import type { PolicyEnv } from "../src/pi-extension/policy.ts";
import { AgentHost } from "../src/server/agent-host.ts";
import { decodeAsk, decodeDecision, encodeAsk } from "../src/shared/permission-wire.ts";
import { permissionPrompt, permissionRemark } from "../src/client/view-model/tool-card.ts";
import { fakeSpawner, until } from "./helpers/fake-child.ts";
import type { Command, FakeChild } from "./helpers/fake-child.ts";

/** home/ with the project, a Git repository beside it, a plain folder, a file at the top and a secret. */
let base: string;
let home: string;
let project: string;
let repo: string;
let plain: string;
let listFile: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "pi-desk-folder-ask-")));
  home = join(base, "home");
  project = join(home, "code", "app");
  repo = join(home, "projects", "app-preview");
  plain = join(home, "notes", "2026");
  mkdirSync(join(project, "src"), { recursive: true });
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(join(repo, "src", "server"), { recursive: true });
  mkdirSync(plain, { recursive: true });
  mkdirSync(join(home, ".ssh"), { recursive: true });
  writeFileSync(join(repo, "src", "server", "web-server.ts"), "export {};\n");
  writeFileSync(join(plain, "todo.md"), "- x\n");
  writeFileSync(join(home, "loose.txt"), "x\n");
  writeFileSync(join(home, ".ssh", "id"), "secret\n");
  listFile = join(base, "pi-desk-private", "folders.json");
});

const none = new Set<string>();

describe("what the policy offers for a path outside", () => {
  const env = (extra: Partial<PolicyEnv> = {}): PolicyEnv => ({ cwd: project, home, sealed: [dirname(listFile)], offerFolders: true, ...extra });

  it("offers the Git repository the path is in, for a change and for a read", () => {
    const file = join(repo, "src", "server", "web-server.ts");
    expect(evaluate("edit", { path: file, edits: [] }, env(), none)).toEqual({ action: "ask", kind: "folder", path: file, folder: repo, write: true });
    expect(evaluate("read", { path: file }, env(), none)).toEqual({ action: "ask", kind: "folder", path: file, folder: repo, write: false });
    // A file that does not exist yet: the repository still holds it.
    expect(evaluate("write", { path: join(repo, "src", "new", "x.ts"), content: "" }, env(), none)).toMatchObject({ action: "ask", folder: repo });
  });

  it("offers the nearest folder when the path is in no repository", () => {
    expect(evaluate("read", { path: join(plain, "todo.md") }, env(), none)).toMatchObject({ action: "ask", folder: plain });
    expect(evaluate("ls", { path: plain }, env(), none)).toMatchObject({ action: "ask", folder: plain });
  });

  it("offers nothing, and refuses as before, where the folder could not be added or the place holds secrets", () => {
    for (const path of [join(home, "loose.txt"), join(home, ".ssh", "id"), listFile, "/"]) {
      expect(evaluate("read", { path }, env(), none), path).toMatchObject({ action: "block" });
    }
  });

  it("refuses a search pattern that could leave, instead of asking about the folder first", () => {
    expect(evaluate("grep", { pattern: "x", path: repo, glob: "../**" }, env(), none)).toMatchObject({ action: "block" });
  });

  it("asks nothing when Pi Desk cannot ask: the refusal tells Pi the user can link a folder to the project", () => {
    const verdict = evaluate("read", { path: join(plain, "todo.md") }, env({ offerFolders: false }), none);
    expect(verdict).toMatchObject({ action: "block", reason: expect.stringContaining("Link a folder…") });
  });

  it("still refuses a change in a folder added for reading only, without asking", () => {
    expect(evaluate("edit", { path: join(plain, "todo.md"), edits: [] }, env({ folders: [plain], readOnly: [plain] }), none)).toMatchObject({ action: "block" });
  });
});

describe("the gate asks, and checks the call again after the answer", () => {
  function harness(answer: (title: string, options: string[]) => string | undefined, canAddFolders = true) {
    const asked: string[][] = [];
    const titles: string[] = [];
    const decisions: string[] = [];
    const ctx: GateContext = {
      cwd: project,
      hasUI: true,
      ui: {
        select: async (title, options) => {
          asked.push(options);
          titles.push(title);
          return answer(title, options);
        },
        setStatus: (_key, text) => void decisions.push(decodeDecision(text)?.decision ?? ""),
      },
      sessionManager: { getSessionId: () => "s1" },
    };
    const gate = createGate({ foldersFor: (sessionId) => readFolderList(listFile, sessionId, home), canAddFolders, canSandbox: false, settingsFor: () => ({ settings: NO_SETTINGS, sealed: [] }) });
    return { asked, titles, decisions, run: (toolName: string, input: unknown) => gate({ toolCallId: "t1", toolName, input }, ctx) };
  }

  it("asks with the folder to add; once the server has added it, the call runs on the checked path", async () => {
    const file = join(repo, "src", "server", "web-server.ts");
    const h = harness(() => {
      writeFolderList(listFile, "s1", [repo]); // what the server does before it passes the answer on
      return "folder";
    });
    const input = { path: file, edits: [] };
    expect(await h.run("edit", input)).toBeUndefined();
    expect(decodeAsk(h.titles[0])).toEqual({ toolCallId: "t1", toolName: "edit", kind: "folder", path: file, folder: repo, choices: ["folder", "deny"] });
    expect(h.asked[0]).toEqual(["folder", "deny"]); // a change is not offered "reading only"
    expect(input.path).toBe(file);
    expect(h.decisions).toEqual(["folder"]);
  });

  it("offers reading only for a read, and honours it", async () => {
    const h = harness(() => {
      writeFolderList(listFile, "s1", [plain], [plain]);
      return "folder-read";
    });
    expect(await h.run("read", { path: join(plain, "todo.md") })).toBeUndefined();
    expect(h.asked[0]).toEqual(["folder", "folder-read", "deny"]);
    expect(h.decisions).toEqual(["folder-read"]);
  });

  it("refuses the call when the answer was yes but the folder is not in the list", async () => {
    const h = harness(() => "folder");
    expect(await h.run("read", { path: join(plain, "todo.md") })).toMatchObject({ block: true });
    expect(h.decisions).toEqual(["blocked"]);
  });

  it("refuses a change when the folder was added for reading only", async () => {
    const h = harness(() => {
      writeFolderList(listFile, "s1", [plain], [plain]);
      return "folder"; // whatever the answer says, the list is what counts
    });
    expect(await h.run("write", { path: join(plain, "new.md"), content: "x" })).toMatchObject({ block: true, reason: expect.stringContaining("reading only") });
  });

  it("denies, and does not ask where the server cannot add folders", async () => {
    const denied = harness(() => "deny");
    // Pi is told it may ask again by running the call again, not to send the user looking for a control.
    expect(await denied.run("read", { path: join(plain, "todo.md") })).toMatchObject({ block: true, reason: expect.stringContaining("run the same call again") });
    expect(denied.decisions).toEqual(["denied"]);

    const mute = harness(() => "folder", false);
    expect(await mute.run("read", { path: join(plain, "todo.md") })).toMatchObject({ block: true, reason: expect.stringContaining("outside") });
    expect(mute.asked).toEqual([]);
  });
});

describe("the server adds the folder when the user allows it", () => {
  function host(threaded: boolean) {
    const spawner = fakeSpawner((child: FakeChild) => {
      child.onCommand = (c: Command) => {
        if (c.type === "get_state") {
          child.announceGate();
          child.ok(c, { sessionId: "s1", thinkingLevel: "off", isStreaming: false });
        } else if (c.type === "get_messages") child.ok(c, { messages: [] });
        else child.ok(c);
      };
    });
    const saved: Array<{ folders: readonly string[]; readOnly: readonly string[] | undefined }> = [];
    let closed: string[] = [];
    const agent = new AgentHost({
      projectDir: project,
      spawn: spawner.spawn,
      launch: () => ({ command: "pi", args: [], env: {} }),
      shutdownGraceMs: 20,
      foldersFile: listFile,
      ...(threaded
        ? {
            folderStore: { load: () => [], save: (_s: string, folders: readonly string[], readOnly?: readonly string[]) => void (saved.push({ folders, readOnly }), (closed = [...(readOnly ?? [])])) },
            readOnlyFolders: (folders: readonly string[]) => folders.filter((f) => closed.includes(f)),
          }
        : {}),
    });
    const ask = (id: string, payload: Record<string, unknown>) =>
      spawner.children[0]!.emitRecord({ type: "extension_ui_request", id, method: "select", title: encodeAsk(payload as never), options: (payload["choices"] as string[]) ?? [] });
    const responses = () => spawner.children[0]!.received.filter((c) => c.type === "extension_ui_response");
    return { agent, ask, responses, saved };
  }
  const question = (folder: string) => ({ toolCallId: "c1", toolName: "read", kind: "folder", path: join(folder, "todo.md"), folder, choices: ["folder", "folder-read", "deny"] });

  it("adds the folder before Pi hears the answer", async () => {
    const { agent, ask, responses } = host(false);
    await agent.start();
    ask("d1", question(plain));
    await until(() => agent.getState().permissions.length === 1);
    agent.answerPermission("d1", "folder");
    expect(readFolderList(listFile, "s1", home).folders).toEqual([plain]);
    expect(agent.getState().folders).toEqual([plain]);
    await until(() => responses().length === 1);
    expect(responses()[0]).toMatchObject({ id: "d1", value: "folder" });
    await agent.stop();
  });

  it("offers reading only where a thread can keep it, and adds the folder read-only", async () => {
    const single = host(false);
    await single.agent.start();
    single.ask("d1", question(plain));
    await until(() => single.agent.getState().permissions.length === 1);
    expect(single.agent.getState().permissions[0]!.choices).toEqual(["folder", "deny"]);
    expect(() => single.agent.answerPermission("d1", "folder-read")).toThrow();
    await single.agent.stop();

    const threaded = host(true);
    await threaded.agent.start();
    threaded.ask("d2", question(plain));
    await until(() => threaded.agent.getState().permissions.length === 1);
    threaded.agent.answerPermission("d2", "folder-read");
    expect(threaded.saved.at(-1)).toEqual({ folders: [plain], readOnly: [plain] });
    expect(readFolderList(listFile, "s1", home)).toMatchObject({ folders: [plain], readOnly: [plain] });
    await threaded.agent.stop();
  });

  it("still answers Pi when the folder cannot be added, and says why", async () => {
    const { agent, ask, responses } = host(false);
    await agent.start();
    ask("d1", question(join(home, "gone")));
    await until(() => agent.getState().permissions.length === 1);
    agent.answerPermission("d1", "folder");
    await until(() => responses().length === 1);
    expect(agent.getState().folders).toEqual([]);
    expect(JSON.stringify(agent.getState().timeline)).toContain("could not be added");
    await agent.stop();
  });
});

describe("how the question reads", () => {
  it("names the folder as the thing allowed, and says what for", () => {
    const prompt = permissionPrompt({ requestId: "d1", toolCallId: "c1", toolName: "edit", kind: "folder", path: "/r/src/a.ts", folder: "/r", choices: ["folder", "deny"] });
    expect(prompt.subject).toBe("/r");
    expect(prompt.question).toContain("Allow this folder?");
    expect(prompt.note).toContain("/r/src/a.ts");
    expect(prompt.choices.map((c) => c.choice)).toEqual(["folder", "deny"]);
    expect(permissionRemark("folder")).toContain("added this folder");
    expect(permissionRemark("folder-read")).toContain("reading only");
  });
});
