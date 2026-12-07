/**
 * Asking for a folder: a file tool refused only because its path is outside
 * the thread's folders offers the one folder that would let it run, and the
 * call runs once the user adds it. Nothing else is ever granted this way.
 */
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { createGate } from "../src/pi-extension/permission-gate.ts";
import type { GateContext } from "../src/pi-extension/permission-gate.ts";
import type { FolderList } from "../src/pi-extension/folder-list.ts";
import { evaluate, suggestFolder } from "../src/pi-extension/policy.ts";
import { decodeAsk, decodeDecision, encodeAsk } from "../src/shared/permission-wire.ts";
import { permissionPrompt, permissionRemark } from "../src/client/view-model/tool-card.ts";

let base: string;
let home: string;
let project: string;
let repo: string;
let plain: string;
beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "pi-desk-folder-ask-")));
  home = join(base, "home");
  project = join(home, "code", "pi-desk");
  repo = join(home, "code", "other-repo");
  plain = join(base, "scratch", "notes");
  for (const d of [project, join(repo, ".git"), join(repo, "src"), plain, join(home, ".ssh"), join(base, "sealed")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(home, ".ssh", "id_ed25519"), "key");
});

describe("which folder is offered", () => {
  const env = () => ({ cwd: project, home, sealed: [join(base, "sealed")] });

  it("offers the repository a file is in, also for a file that does not exist yet", () => {
    expect(suggestFolder(join(repo, "src", "deep", "new.ts"), env())).toBe(repo);
  });

  it("offers the deepest folder that exists when the file is in no repository", () => {
    expect(suggestFolder(join(plain, "a", "b.md"), env())).toBe(plain);
  });

  it("offers nothing that would open the home folder, secrets, sealed places, or a folder holding them", () => {
    expect(suggestFolder(join(home, ".zshrc"), env())).toBeNull();
    expect(suggestFolder(join(home, ".ssh", "id_ed25519"), env())).toBeNull();
    expect(suggestFolder(join(base, "sealed", "x.json"), env())).toBeNull();
    expect(suggestFolder(join(base, "x.txt"), env())).toBeNull(); // base holds the home folder
    expect(suggestFolder("relative/path", env())).toBeNull();
  });

  it("is attached to a refusal for being outside, with what the tool needs, and to nothing else", () => {
    expect(evaluate("write", { path: join(repo, "a.ts"), content: "" }, env(), new Set())).toMatchObject({ action: "block", folder: { path: repo, file: join(repo, "a.ts"), access: "write" } });
    expect(evaluate("read", { path: join(plain, "n.md") }, env(), new Set())).toMatchObject({ action: "block", folder: { path: plain, access: "read" } });
    const notEnabled = evaluate("mcp__x", {}, env(), new Set());
    expect(notEnabled).toMatchObject({ action: "block" });
    expect("folder" in notEnabled).toBe(false);
    const readOnly = evaluate("write", { path: join(repo, "a.ts"), content: "" }, { ...env(), folders: [repo], readOnly: [repo] }, new Set());
    expect(readOnly).toMatchObject({ action: "block" });
    expect("folder" in readOnly).toBe(false); // a read-only folder is changed under Folders in play, not by a question
  });
});

describe("the gate's question", () => {
  function setup(answer: string | undefined, hasUI = true) {
    let list: FolderList = { folders: [], readOnly: [], sealed: [] };
    const statuses: string[] = [];
    const asked: string[] = [];
    const gate = createGate({ foldersFor: () => list, settingsFor: () => ({ settings: { mode: "ask", defaultMode: "ask", projectRules: [], globalRules: [], readAnywhere: false }, sealed: [] }), canSandbox: false });
    const ctx: GateContext = {
      cwd: project,
      hasUI,
      ui: {
        select: async (title, options) => {
          asked.push(title);
          expect(options).toEqual(["session", "deny"]);
          // What the server does before it passes "session" on: the folder joins the list the gate reads.
          if (answer === "session") list = { folders: [repo], readOnly: [], sealed: [] };
          return answer;
        },
        setStatus: (_key, text) => void (text && statuses.push(text)),
      },
      sessionManager: { getSessionId: () => "s1" },
    };
    return { gate: (input: unknown, tool = "write") => gate({ toolCallId: "c1", toolName: tool, input }, ctx), asked, decisions: () => statuses.map((s) => decodeDecision(s)?.decision) };
  }

  it("runs the same call once the folder is added, on the checked path, and says why it ran", async () => {
    const s = setup("session");
    const input = { path: join(repo, "src", "a.ts"), content: "x" };
    expect(await s.gate(input)).toBeUndefined();
    expect(decodeAsk(s.asked[0])).toEqual({ toolCallId: "c1", toolName: "write", kind: "folder", path: repo, file: join(repo, "src", "a.ts"), access: "write", choices: ["session", "deny"] });
    expect(input.path).toBe(join(repo, "src", "a.ts"));
    expect(s.decisions()).toEqual(["folder"]);
  });

  it("refuses on deny or a dismissed question, telling Pi not to try another way", async () => {
    for (const answer of ["deny", undefined]) {
      const s = setup(answer);
      expect(await s.gate({ path: join(repo, "a.ts"), content: "" })).toMatchObject({ block: true, reason: expect.stringContaining("did not add") });
      expect(s.decisions()).toEqual(["denied"]);
    }
  });

  it("does not ask where nobody can answer", async () => {
    const s = setup("session", false);
    expect(await s.gate({ path: join(repo, "a.ts"), content: "" })).toMatchObject({ block: true });
    expect(s.asked).toEqual([]);
  });

  it("does not run the call when the folder did not really join the list", async () => {
    // The stand-in server always adds `repo`; the call wants `plain`, so it is judged again and still refused.
    const s = setup("session");
    expect(await s.gate({ path: join(plain, "x.md") }, "read")).toMatchObject({ block: true, reason: expect.stringContaining("outside") });
    expect(s.decisions()).toEqual(["blocked"]);
  });
});

describe("the wire and the card", () => {
  const question = { toolCallId: "c1", toolName: "edit", kind: "folder" as const, path: "/w/repo", file: "/w/repo/a.ts", access: "write" as const, choices: ["session" as const, "deny" as const] };

  it("travels whole, and a folder question that offers any other answer is not one", () => {
    expect(decodeAsk(encodeAsk(question))).toEqual(question);
    expect(decodeAsk(encodeAsk({ ...question, choices: ["once", "session", "deny"] }))).toBeNull();
    expect(decodeAsk(encodeAsk({ ...question, path: "relative" }))).toBeNull();
    const { access: _drop, ...noAccess } = question;
    expect(decodeAsk(encodeAsk(noAccess))).toBeNull();
  });

  it("says exactly which folder, for what, and how to take it back", () => {
    const prompt = permissionPrompt({ requestId: "r1", ...question });
    expect(prompt.subject).toBe("/w/repo");
    expect(prompt.note).toContain("/w/repo/a.ts");
    expect(prompt.note).toContain("Folders in play");
    expect(prompt.choices).toEqual([{ choice: "session", label: "Add folder to this thread" }, { choice: "deny", label: "Deny" }]);
    expect(permissionPrompt({ requestId: "r2", ...question, access: "read" }).choices[0]?.label).toContain("read only");
    expect(permissionRemark("folder")).toContain("added the folder");
  });
});
