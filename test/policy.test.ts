import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { ALLOWED_TOOLS, evaluate, resolveInProject } from "../src/pi-extension/policy.ts";
import type { PolicyEnv, Verdict } from "../src/pi-extension/policy.ts";

/**
 * A real folder tree, because the policy's hard cases are about real symlinks:
 *
 *   base/project/            the project
 *     src/a.ts
 *     link-out  -> base/outside          (a folder outside)
 *     file-out  -> base/outside/secret   (a file outside)
 *     dangling  -> base/outside/nothing  (target does not exist)
 *     link-in   -> project/src           (stays inside)
 *   base/project-two/b.ts    shares a name prefix with the project
 *   base/outside/secret
 *   base/home/               stands in for the home directory
 *   base/alias -> project    another way to spell the project
 */
let base: string;
let project: string;
let env: PolicyEnv;
const none: ReadonlySet<string> = new Set();

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "pi-desk-policy-")));
  project = join(base, "project");
  for (const dir of ["project/src", "project-two", "outside", "home"]) mkdirSync(join(base, dir), { recursive: true });
  writeFileSync(join(project, "src/a.ts"), "a");
  writeFileSync(join(base, "project-two/b.ts"), "b");
  writeFileSync(join(base, "outside/secret"), "s");
  symlinkSync(join(base, "outside"), join(project, "link-out"));
  symlinkSync(join(base, "outside/secret"), join(project, "file-out"));
  symlinkSync(join(base, "outside/nothing"), join(project, "dangling"));
  symlinkSync(join(project, "src"), join(project, "link-in"));
  symlinkSync(project, join(base, "alias"));
  env = { cwd: project, home: join(base, "home") };
});

const inside = (raw: string) => resolveInProject(raw, env);

describe("resolveInProject: what counts as inside the project", () => {
  it("accepts relative and absolute paths in the project and returns them absolute", () => {
    expect(inside("src/a.ts")).toEqual({ inside: true, path: join(project, "src/a.ts") });
    expect(inside(join(project, "src/a.ts"))).toEqual({ inside: true, path: join(project, "src/a.ts") });
    expect(inside(".")).toEqual({ inside: true, path: project });
    expect(inside("")).toEqual({ inside: true, path: project });
    expect(inside("src/../src/./a.ts")).toEqual({ inside: true, path: join(project, "src/a.ts") });
  });

  it("accepts a file that does not exist yet, in a folder that may not exist yet either", () => {
    expect(inside("new.txt")).toEqual({ inside: true, path: join(project, "new.txt") });
    expect(inside("deep/er/new.txt")).toEqual({ inside: true, path: join(project, "deep/er/new.txt") });
  });

  it("refuses paths that leave the project", () => {
    for (const raw of ["..", "../outside/secret", "src/../../outside/secret", "/etc/hosts", "/", join(base, "outside/secret")]) {
      expect(inside(raw), raw).toMatchObject({ inside: false });
    }
  });

  it("is not fooled by a sibling folder whose name starts the same way", () => {
    expect(inside(join(base, "project-two/b.ts"))).toMatchObject({ inside: false });
    expect(inside("../project-two/b.ts")).toMatchObject({ inside: false });
  });

  it("follows symlinks: a link out of the project is outside, however it is spelled", () => {
    expect(inside("link-out/secret")).toEqual({ inside: false, shown: join(base, "outside/secret") });
    expect(inside("file-out")).toMatchObject({ inside: false });
    expect(inside("link-out/new-file.txt")).toMatchObject({ inside: false }); // would be created outside
    expect(inside("link-in/a.ts")).toMatchObject({ inside: true }); // a link that stays inside is fine
  });

  it("refuses a symlink whose target does not exist: writing to it would create the file outside", () => {
    expect(inside("dangling")).toMatchObject({ inside: false });
    expect(inside("dangling/x.txt")).toMatchObject({ inside: false });
  });

  it("accepts another spelling of the project that really is the project", () => {
    expect(inside(join(base, "alias/src/a.ts"))).toMatchObject({ inside: true });
  });

  it("reads the path the way Pi will: ~, a leading @, file:// URLs and odd spaces", () => {
    // Each of these would look harmless, or relative, to a check that took the text literally.
    expect(inside("~/.ssh/id_rsa")).toEqual({ inside: false, shown: join(base, "home/.ssh/id_rsa") });
    expect(inside("~")).toMatchObject({ inside: false });
    expect(inside("@~/.ssh/id_rsa")).toMatchObject({ inside: false });
    expect(inside("@/etc/hosts")).toMatchObject({ inside: false });
    expect(inside("file:///etc/hosts")).toMatchObject({ inside: false });
    expect(inside("~ /x")).toMatchObject({ inside: true, path: join(project, "~ /x") }); // "~ /x" is just an odd folder name
    // And the same spellings are fine when they do lead into the project.
    expect(inside("@src/a.ts")).toEqual({ inside: true, path: join(project, "src/a.ts") });
    expect(inside(pathToFileURL(join(project, "src/a.ts")).href)).toEqual({ inside: true, path: join(project, "src/a.ts") });
  });

  it("returns a path that Pi's resolver will not reinterpret", () => {
    for (const raw of ["@src/a.ts", "src b.ts", "@@x", "~x", "a/~/b"]) {
      const checked = inside(raw);
      if (!checked.inside) throw new Error(`${raw} should be inside`);
      expect(checked.path.startsWith(project + "/")).toBe(true);
      expect(checked.path).not.toMatch(/[  -   　]/);
    }
  });

  it("refuses what it cannot make sense of", () => {
    expect(inside("a\0b")).toMatchObject({ inside: false });
    expect(inside("file://%zz")).toMatchObject({ inside: false });
    expect(resolveInProject("a.ts", { cwd: join(base, "no-such-project") })).toMatchObject({ inside: false });
  });
});

describe("evaluate: which calls run, which are refused, which ask", () => {
  const verdict = (tool: string, input: unknown, grants: ReadonlySet<string> = none): Verdict => evaluate(tool, input, env, grants);

  it("enables exactly these tools", () => {
    expect(ALLOWED_TOOLS).toEqual(["read", "ls", "grep", "find", "write", "edit", "bash"]);
    for (const tool of ["powershell", "mcp__fs__delete", "READ", "read ", "", "constructor", "__proto__", "toString"]) {
      expect(verdict(tool, { path: "src/a.ts" }), tool).toMatchObject({ action: "block", reason: expect.stringContaining("not enabled") });
    }
  });

  it("lets the read-only tools run inside the project without asking, on the checked path", () => {
    expect(verdict("read", { path: "src/a.ts" })).toEqual({ action: "allow", standing: false, path: join(project, "src/a.ts") });
    expect(verdict("ls", {})).toEqual({ action: "allow", standing: false }); // no path: Pi uses the project folder
    expect(verdict("ls", { path: null })).toEqual({ action: "allow", standing: false });
    expect(verdict("grep", { pattern: "x", path: "src", glob: "**/*.ts" })).toMatchObject({ action: "allow", path: join(project, "src") });
    expect(verdict("find", { pattern: "*.ts" })).toMatchObject({ action: "allow" });
  });

  it("refuses every file tool outside the project, without asking", () => {
    for (const tool of ["read", "ls", "grep", "find", "write", "edit"]) {
      const v = verdict(tool, { path: "/etc/hosts", pattern: "x", content: "x", edits: [] }, new Set(["change"]));
      expect(v, tool).toMatchObject({ action: "block", reason: expect.stringContaining("outside it") });
    }
    expect(verdict("read", { path: "link-out/secret" })).toMatchObject({ action: "block" });
    expect(verdict("write", { path: "dangling", content: "x" })).toMatchObject({ action: "block" });
  });

  it("refuses search patterns that could reach outside the search path", () => {
    for (const pattern of ["../*", "a/../../b", "/etc/*", "~/x", "!../x", "..\\x"]) {
      expect(verdict("find", { pattern }), pattern).toMatchObject({ action: "block" });
      expect(verdict("grep", { pattern: "x", glob: pattern }), pattern).toMatchObject({ action: "block" });
    }
    // grep's own `pattern` is a regular expression over file contents, not a path.
    expect(verdict("grep", { pattern: "\\.\\./etc" })).toMatchObject({ action: "allow" });
    expect(verdict("find", { pattern: "a..b/*.ts" })).toMatchObject({ action: "allow" });
  });

  it("asks before changing a file, naming the exact path", () => {
    expect(verdict("write", { path: "new.txt", content: "x" })).toEqual({ action: "ask", kind: "change", grant: "change", path: join(project, "new.txt") });
    expect(verdict("edit", { path: "src/a.ts", edits: [] })).toEqual({ action: "ask", kind: "change", grant: "change", path: join(project, "src/a.ts") });
  });

  it("asks before running a command, naming the exact command", () => {
    expect(verdict("bash", { command: "npm test" })).toEqual({ action: "ask", kind: "command", grant: "command:npm test", command: "npm test" });
  });

  it("a session grant for file changes covers write and edit in the project, and nothing else", () => {
    const grants = new Set(["change"]);
    expect(verdict("write", { path: "new.txt", content: "x" }, grants)).toEqual({ action: "allow", standing: true, path: join(project, "new.txt") });
    expect(verdict("edit", { path: "src/a.ts", edits: [] }, grants)).toMatchObject({ action: "allow", standing: true });
    expect(verdict("write", { path: "../outside/x", content: "x" }, grants)).toMatchObject({ action: "block" });
    expect(verdict("bash", { command: "rm -rf ." }, grants)).toMatchObject({ action: "ask" });
  });

  it("a session grant for a command covers that exact command only", () => {
    const grants = new Set(["command:npm test"]);
    expect(verdict("bash", { command: "npm test" }, grants)).toEqual({ action: "allow", standing: true });
    for (const command of ["npm test && rm -rf .", "npm test ", " npm test", "npm  test", "NPM test", "npm test\nrm x"]) {
      expect(verdict("bash", { command }, grants), JSON.stringify(command)).toMatchObject({ action: "ask" });
    }
    expect(verdict("write", { path: "a", content: "" }, grants)).toMatchObject({ action: "ask" });
  });

  it("refuses calls whose arguments make no sense, rather than guessing", () => {
    expect(verdict("read", {})).toMatchObject({ action: "block" });
    expect(verdict("read", { path: 7 })).toMatchObject({ action: "block" });
    expect(verdict("write", null)).toMatchObject({ action: "block" });
    expect(verdict("edit", "path")).toMatchObject({ action: "block" });
    for (const command of [undefined, null, "", "  \n", 5, ["ls"]]) expect(verdict("bash", { command })).toMatchObject({ action: "block" });
  });
});
