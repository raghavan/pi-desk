/**
 * "Read anywhere": the reading tools may leave the thread's folders; changes
 * may not; places that hold secrets stay closed.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGate } from "../src/pi-extension/permission-gate.ts";
import { changePermissionSettings, readPermissionSettings } from "../src/pi-extension/permission-settings.ts";
import { evaluate } from "../src/pi-extension/policy.ts";
import type { PolicyEnv } from "../src/pi-extension/policy.ts";
import { containsSecrets, secretReason } from "../src/pi-extension/secrets.ts";
import { FileService } from "../src/server/reader/file-service.ts";
import { decodeDecision } from "../src/shared/permission-wire.ts";
import { parseClientMsg } from "../src/shared/protocol.ts";

let base: string;
let home: string;
let project: string;
let elsewhere: string;
let env: PolicyEnv;
const none: ReadonlySet<string> = new Set();
const file = (path: string, text = "x"): string => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
};

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "pi-desk-read-")));
  home = join(base, "home");
  project = join(home, "code", "app");
  elsewhere = join(home, "notes");
  file(join(project, "src", "a.ts"));
  file(join(elsewhere, "plan.md"));
  file(join(home, ".ssh", "id_ed25519"));
  file(join(home, ".aws", "credentials"));
  file(join(home, ".pi", "agent", "auth.json"));
  file(join(home, "other", ".env"));
  file(join(home, "other", ".env.example"));
  file(join(home, "other", "server.pem"));
  file(join(base, "state", "permissions", "permissions.json"), "{}");
  env = { cwd: project, home, sealed: [join(base, "state", "permissions")], readAnywhere: true };
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("read anywhere, in the policy", () => {
  it("is off unless asked for: a read outside is blocked as before", () => {
    expect(evaluate("read", { path: join(elsewhere, "plan.md") }, { ...env, readAnywhere: false }, none)).toMatchObject({ action: "block" });
    expect(evaluate("read", { path: join(elsewhere, "plan.md") }, { cwd: project, home }, none)).toMatchObject({ action: "block" });
  });

  it("lets every reading tool leave the thread's folders, and says so", () => {
    expect(evaluate("read", { path: join(elsewhere, "plan.md") }, env, none)).toEqual({ action: "allow", standing: false, path: join(elsewhere, "plan.md"), outside: true });
    expect(evaluate("ls", { path: elsewhere }, env, none)).toMatchObject({ action: "allow", outside: true });
    expect(evaluate("grep", { pattern: "x", path: elsewhere }, env, none)).toMatchObject({ action: "allow", outside: true });
    expect(evaluate("find", { pattern: "*.md", path: elsewhere }, env, none)).toMatchObject({ action: "allow", outside: true });
    expect(evaluate("read", { path: "~/notes/plan.md" }, env, none)).toMatchObject({ action: "allow", outside: true });
    // Inside the thread's folders nothing changes, and nothing is marked.
    expect(evaluate("read", { path: "src/a.ts" }, env, none)).toEqual({ action: "allow", standing: false, path: join(project, "src", "a.ts") });
  });

  it("does not let a change leave them, in either mode, with or without a grant", () => {
    const target = { path: join(elsewhere, "plan.md"), content: "x" };
    for (const tool of ["write", "edit"]) {
      expect(evaluate(tool, target, env, none)).toMatchObject({ action: "block" });
      expect(evaluate(tool, target, env, new Set(["change"]))).toMatchObject({ action: "block" });
      expect(evaluate(tool, target, { ...env, auto: { saved: new Set() } }, none)).toMatchObject({ action: "block" });
    }
  });

  it("keeps places that hold secrets closed, however they are reached", () => {
    for (const path of [join(home, ".ssh", "id_ed25519"), join(home, ".ssh"), join(home, ".aws", "credentials"), join(home, ".pi", "agent", "auth.json"), join(home, "other", ".env"), join(home, "other", "server.pem"), "~/.ssh/id_ed25519", join(home, "notes", "..", ".ssh", "id_ed25519")]) {
      const verdict = evaluate("read", { path }, env, none);
      expect(verdict, path).toMatchObject({ action: "block" });
      expect(verdict.action === "block" && verdict.reason).toContain("places that hold secrets");
    }
    // Through a link with an innocent name.
    symlinkSync(join(home, ".ssh"), join(elsewhere, "keys"));
    symlinkSync(join(home, "other", ".env"), join(elsewhere, "settings.txt"));
    expect(evaluate("read", { path: join(elsewhere, "keys", "id_ed25519") }, env, none)).toMatchObject({ action: "block" });
    expect(evaluate("read", { path: join(elsewhere, "settings.txt") }, env, none)).toMatchObject({ action: "block" });
    // Pi Desk's own sealed folder.
    expect(evaluate("read", { path: join(base, "state", "permissions", "permissions.json") }, env, none)).toMatchObject({ action: "block" });
    // An example file a repository ships is not a secret.
    expect(evaluate("read", { path: join(home, "other", ".env.example") }, env, none)).toMatchObject({ action: "allow" });
  });

  it("refuses a search of a folder that has such a place inside it, and lists it all the same", () => {
    for (const path of [home, base, "/", "~"]) {
      expect(evaluate("grep", { pattern: "x", path }, env, none), path).toMatchObject({ action: "block" });
      expect(evaluate("find", { pattern: "*", path }, env, none), path).toMatchObject({ action: "block" });
    }
    expect(evaluate("ls", { path: home }, env, none)).toMatchObject({ action: "allow", outside: true }); // names only
    expect(evaluate("grep", { pattern: "x", path: join(home, "code") }, env, none)).toMatchObject({ action: "allow" });
  });

  it("inside the thread's own folders a project's .env is still the project's business", () => {
    file(join(project, ".env"));
    expect(evaluate("read", { path: ".env" }, env, none)).toMatchObject({ action: "allow" });
  });
});

describe("the list of secret places", () => {
  it("knows the usual ones and leaves ordinary files alone", () => {
    for (const path of ["/h/.ssh/config", "/h/.gnupg/x", "/h/Library/Keychains/login.keychain-db", "/h/.netrc", "/h/.config/gh/hosts.yml", "/x/id_rsa", "/x/id_rsa.pub", "/x/prod.key", "/x/credentials.json", "/x/secrets.yaml", "/x/service-account-prod.json", "/x/.env.production", "/x/api-tokens.json"]) expect(secretReason(path, "/h"), path).not.toBeNull();
    for (const path of ["/h/notes/plan.md", "/x/keyboard.ts", "/x/environment.ts", "/x/tokenizer.ts", "/x/.env.example", "/x/credentials.md", "/h/.config/app/settings.json", "/x/monkey.txt"]) expect(secretReason(path, "/h"), path).toBeNull();
    expect(containsSecrets("/h", "/h")).toBe(true);
    expect(containsSecrets("/", "/h")).toBe(true);
    expect(containsSecrets("/h/Library", "/h")).toBe(true);
    expect(containsSecrets("/h/code", "/h")).toBe(false);
  });
});

describe("the switch", () => {
  it("is off in a new, missing or damaged file, and only `true` turns it on", () => {
    const settings = join(base, "s", "permissions.json");
    expect(readPermissionSettings(settings, project).readAnywhere).toBe(false);
    expect(changePermissionSettings(settings, project, { type: "read_anywhere", on: true }).readAnywhere).toBe(true);
    expect(readPermissionSettings(settings, join(base, "another-project")).readAnywhere).toBe(true); // one switch for every project
    expect(changePermissionSettings(settings, project, { type: "mode", mode: "ask" }).readAnywhere).toBe(true); // other changes keep it
    expect(changePermissionSettings(settings, project, { type: "read_anywhere", on: false }).readAnywhere).toBe(false);
    for (const damaged of ['{"readAnywhere":"yes"}', '{"readAnywhere":1}', "{ not json", "[]"]) {
      writeFileSync(settings, damaged);
      expect(readPermissionSettings(settings, project).readAnywhere, damaged).toBe(false);
    }
    expect(parseClientMsg(JSON.stringify({ kind: "set_read_anywhere", reqId: "c1", on: true }))).toEqual({ kind: "set_read_anywhere", reqId: "c1", on: true });
    expect(parseClientMsg(JSON.stringify({ kind: "set_read_anywhere", reqId: "c1", on: "yes" }))).toBeNull();
  });

  it("is read by the gate before every call, and the card is told a read was outside", async () => {
    const settings = join(base, "s", "permissions.json");
    const said: string[] = [];
    const gate = createGate({ foldersFor: () => ({ folders: [], sealed: [] }), settingsFor: (cwd) => ({ settings: { ...readPermissionSettings(settings, cwd) }, sealed: [dirname(settings)] }), canSandbox: false });
    const ctx = { cwd: project, hasUI: true, ui: { select: async () => undefined, setStatus: (_key: string, text: string | undefined) => void (text && said.push(text)) }, sessionManager: { getSessionId: () => "s1" } };
    const call = (id: string, path: string) => gate({ toolCallId: id, toolName: "read", input: { path } }, ctx);
    expect(await call("t1", join(elsewhere, "plan.md"))).toMatchObject({ block: true });
    changePermissionSettings(settings, project, { type: "read_anywhere", on: true }); // switched on in the middle of a run
    expect(await call("t2", join(elsewhere, "plan.md"))).toBeUndefined();
    expect(await call("t3", join(home, ".ssh", "id_ed25519"))).toMatchObject({ block: true });
    expect(await call("t4", "src/a.ts")).toBeUndefined();
    expect(said.map((text) => decodeDecision(text)).map((d) => `${d?.toolCallId}:${d?.decision}`)).toEqual(["t1:denied", "t2:outside", "t3:blocked"]); // t1: its folder was offered and the question dismissed; a read inside needs no remark
  });
});

describe("the reader", () => {
  it("opens what Pi may read, and nothing it may not", () => {
    const files = new FileService(project);
    expect(() => files.read(join(elsewhere, "plan.md"))).toThrow(/outside the project/);
    let on = true;
    files.setOutside(() => ({ on, sealed: [join(base, "state", "permissions")] }));
    // The home folder of the test is not this machine's: name it through a path the secret list does not need.
    expect(files.read(join(elsewhere, "plan.md")).text).toBe("x");
    expect(() => files.read(join(home, "other", "server.pem"))).toThrow(/holds secrets/);
    expect(() => files.read(join(base, "state", "permissions", "permissions.json"))).toThrow(/holds secrets|own files/);
    on = false;
    expect(() => files.read(join(elsewhere, "plan.md"))).toThrow(/outside the project/);
  });
});
