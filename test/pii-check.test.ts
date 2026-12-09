/**
 * Tests for the PII check.
 *
 * Every sample of personal data below is assembled from pieces at run time
 * (`j("a", "b")`), so this file contains none itself and passes the very
 * check it tests.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { GENERIC_COMPUTER_NAME } from "../scripts/pii/identity.ts";
import { RULE_IDS, SUPPRESS, isPublishableCommitEmail, parseAllowList, scanText } from "../scripts/pii/rules.ts";
import type { ScanContext } from "../scripts/pii/rules.ts";

const j = (...parts: string[]) => parts.join("");
const HEX = "0a1b2c3d4e5f60718293a4b5c6d7e8f9";

const base: ScanContext = { file: "src/a.ts", identity: [], denylist: [], allow: [] };
const scan = (text: string, extra: Partial<ScanContext> = {}) => scanText(text, { ...base, ...extra });
const rules = (text: string, extra: Partial<ScanContext> = {}) => scan(text, extra).findings.map((f) => f.rule);

describe("shapes anyone can recognise", () => {
  it("flags a home folder path, on any system, and reports where it is", () => {
    const path = j("/Us", "ers/zelda/Documents/notes.txt");
    expect(scan(`const p = "${path}";`).findings).toEqual([{ rule: "home-path", line: 1, column: 12, match: j("/Us", "ers/zelda"), message: expect.stringContaining("home folder") }]);
    expect(rules(j("/ho", "me/zelda/.ssh/id_rsa"))).toEqual(["home-path"]);
    expect(rules(j("C:", "\\Us", "ers\\zelda\\code"))).toEqual(["home-path"]);
    expect(scan(`a\nb\n  ${path}`).findings[0]).toMatchObject({ line: 3, column: 3 });
  });

  it("lets placeholder users through", () => {
    for (const name of ["me", "you", "user", "alice", "runner", "Shared"]) {
      expect(rules(j("/Us", `ers/${name}/proj`)), name).toEqual([]);
      expect(rules(j("/ho", `me/${name}/proj`)), name).toEqual([]);
    }
  });

  it("flags paths that only exist on one machine", () => {
    expect(rules(j("/var/fol", "ders/h6/vtzqzntd5vl8_sx/T/tmp.x"))).toEqual(["machine-path"]);
    expect(rules(j("Library/Application Sup", "port/Claude/thing"))).toEqual(["machine-path"]);
    expect(rules(j("/private/tm", "p/claude-501/x"))).toEqual(["machine-path"]);
    expect(rules("/tmp/project/notes.txt and /opt/pi-desk/x")).toEqual([]); // the neutral paths recordings are rewritten to
  });

  it("flags an email address, but not role addresses, placeholders or things that only look like one", () => {
    expect(rules(j("write to zelda.h", "@", "gmail.com today"))).toEqual(["email"]);
    expect(rules(j("z", "@", "corp.co.uk"))).toEqual(["email"]);
    const fine = [
      j("noreply", "@", "anthropic.com"),
      j("12345+someone", "@", "users.noreply.github.com"),
      j("git", "@", "github.com:owner/repo.git"),
      j("name", "@", "example.com"),
      j("you", "@", "company.com"),
      "@earendil-works/pi-coding-agent@1.7.0",
      "electron@45.6.1",
      "icon_16x16@2x.png",
      "@media (prefers-color-scheme: dark)",
    ];
    for (const text of fine) expect(rules(text), text).toEqual([]);
  });

  it("flags identifiers issued by a model provider, and not the stand-ins recordings use", () => {
    for (const prefix of ["resp", "msg", "fc", "call", "chatcmpl"]) expect(rules(j(prefix, "_", HEX)), prefix).toEqual(["provider-id"]);
    for (const text of ["call_demo_1", "call_fixture_3", "fc_fixture_12", "call_demo_r2_4", "msg_start", "resp_ok"]) expect(rules(text), text).toEqual([]);
  });

  it("flags keys and tokens", () => {
    const samples = [
      j("gh", "p_", "A".repeat(36)),
      j("github", "_pat_", "B".repeat(30)),
      j("s", "k-", "proj-", "C".repeat(24)),
      j("AK", "IA", "D".repeat(16)),
      j("xo", "xb-", "1234567890-abcdef"),
      j("-----BEGIN RSA PRIV", "ATE KEY-----"),
      j("ey", "J", "a".repeat(12), ".", "ey", "J", "b".repeat(12), ".", "c".repeat(12)),
      // Shapes this check has to know itself: gitleaks is not always installed.
      j("sk", "_live_", "E".repeat(24)),
      j("AI", "za", "F".repeat(35)),
      j("h", "f_", "G".repeat(34)),
      j("gl", "pat-", "H".repeat(20)),
      j("np", "m_", "I".repeat(36)),
    ];
    for (const text of samples) expect(rules(`token = "${text}"`), text.slice(0, 8)).toEqual(["secret"]);
    expect(rules("const sk = skills; task-runner; AKIDA; npm_config_registry; npm_package_json; sk_live_; half_way")).toEqual([]);
  });

  it("flags a public IP address, and not local, reserved or version-like numbers", () => {
    expect(rules(j("connect to 52.", "14.201.7 now"))).toEqual(["ip-address"]);
    for (const text of ["127.0.0.1", "0.0.0.0", "10.1.2.3", "192.168.1.20", "172.16.0.9", "169.254.1.1", "192.0.2.44", "203.0.113.9", "1.1.1.1", "version 24.23.0", "Chrome 156.0.8078.129", "1.2.3.4.5"]) {
      expect(rules(text), text).toEqual([]);
    }
  });

  it("flags a phone number, and not the range set aside for fiction", () => {
    expect(rules(j("call +1 41", "5 867 5309"))).toEqual(["phone"]);
    expect(rules(j("(41", "5) 867-5309"))).toEqual(["phone"]);
    expect(rules("+1 (415) 555-0172")).toEqual([]);
    expect(rules("a + 1234 and 2026-12-03 and 1796299661336")).toEqual([]);
  });

  it("does not apply the number rules to lock files, where digits and base64 match by chance", () => {
    const text = j("52.", "14.201.7 ", "+1 41", "5 867 5309 ", "/Us", "ers/zelda");
    expect(rules(text, { file: "package-lock.json" })).toEqual(["home-path"]); // still checked for what cannot be chance
    expect(rules(text, { file: "src/a.ts" }).sort()).toEqual(["home-path", "ip-address", "phone"]);
  });
});

describe("facts about this machine and person", () => {
  const identity = [
    { term: "zelda", what: "your user name on this computer" },
    { term: "Zelda Hyrule", what: "your git name" },
    { term: j("/Us", "ers/zelda"), what: "your home folder" },
  ];

  it("flags the user name as a whole word, whatever its case", () => {
    expect(scan("made by Zelda, see zelda's notes", { identity }).findings.map((f) => [f.rule, f.match, f.message])).toEqual([
      ["identity", "Zelda", "your user name on this computer"],
      ["identity", "zelda", "your user name on this computer"],
    ]);
    expect(rules("in -Users-zelda-Library- and zelda_x", { identity })).toEqual(["identity", "identity"]);
  });

  it("does not flag it inside a longer word", () => {
    expect(rules("griselda and zeldas2 and azelda", { identity })).toEqual([]);
  });

  it("flags the full git name", () => {
    expect(rules("Copyright Zelda Hyrule", { identity })).toContain("identity");
  });

  it("ignores terms too short to mean anything", () => {
    expect(rules("me and my id", { identity: [{ term: "me", what: "x" }, { term: "id", what: "x" }] })).toEqual([]);
  });

  it("does not treat a factory computer name as identifying", () => {
    for (const name of ["Mac", "MacBook-Pro", "MacBook-Air-2", "iMac", "mac-mini", "localhost", "ubuntu"]) expect(GENERIC_COMPUTER_NAME.test(name), name).toBe(true);
    for (const name of ["Zeldas-MacBook-Pro", "hyrule-castle", "zelda-mbp"]) expect(GENERIC_COMPUTER_NAME.test(name), name).toBe(false);
  });

  it("flags words from the private list", () => {
    const denylist = ["secret-project", "Acme Corporation"];
    expect(scan("tested on secret-project for acme corporation", { denylist }).findings.map((f) => f.match)).toEqual(["secret-project", "acme corporation"]);
    expect(rules("secret-projects are fine", { denylist })).toEqual([]);
  });
});

describe("what is meant to be there", () => {
  const path = j("/Us", "ers/zelda/x");

  it("is silenced on its own line with a reason, and counted", () => {
    const result = scan(`${path} // ${SUPPRESS} the example in the docs\n${path}`);
    expect(result.findings.map((f) => f.line)).toEqual([2]);
    expect(result.suppressed).toBe(1);
  });

  it("never silences a key or token that way", () => {
    const result = scan(`const key = "${j("gh", "p_", "A".repeat(36))}"; // ${SUPPRESS} a fixture`);
    expect(result.findings.map((f) => f.rule)).toEqual(["secret"]);
    expect(result.suppressed).toBe(0);
  });

  it("is allowed by rule, by what matched, and by file", () => {
    const allow = [{ rule: "home-path", pattern: "zelda$", files: "^docs/", reason: "the worked example in the docs" }];
    expect(rules(path, { allow, file: "docs/guide.md" })).toEqual([]);
    expect(rules(path, { allow, file: "src/a.ts" })).toEqual(["home-path"]); // another file
    expect(rules(j("/Us", "ers/link/x"), { allow, file: "docs/guide.md" })).toEqual(["home-path"]); // another match
    expect(rules(j("z", "@", "corp.io"), { allow: [{ rule: "*", pattern: ".", reason: "everything, for this test" }] })).toEqual([]);
  });

  it("requires every allowance to name a known rule and give a reason", () => {
    const entry = { rule: "email", pattern: "x", reason: "a sentence saying why" };
    expect(parseAllowList(JSON.stringify([entry, { ...entry, rule: "*", files: "^a/" }]))).toHaveLength(2);
    expect(() => parseAllowList("{}")).toThrow(/array/);
    expect(() => parseAllowList(JSON.stringify([{ ...entry, rule: "everything" }]))).toThrow(/"rule"/);
    expect(() => parseAllowList(JSON.stringify([{ ...entry, reason: "ok" }]))).toThrow(/"reason"/);
    expect(() => parseAllowList(JSON.stringify([{ rule: "email", reason: "a sentence saying why" }]))).toThrow(/"pattern"/);
    expect(() => parseAllowList(JSON.stringify([{ ...entry, pattern: "(" }]))).toThrow();
    expect(RULE_IDS).toEqual(["home-path", "machine-path", "email", "provider-id", "secret", "ip-address", "phone", "identity", "private-term"]);
  });
});

describe("commit emails", () => {
  it("accepts only addresses that are not a person's inbox", () => {
    expect(isPublishableCommitEmail(j("12345+someone", "@", "users.noreply.github.com"))).toBe(true);
    expect(isPublishableCommitEmail(j("noreply", "@", "anthropic.com"))).toBe(true);
    for (const email of [j("zelda", "@", "gmail.com"), j("z", "@", "corp.com"), j("x", "@", "users.noreply.github.com.evil.io"), ""]) {
      expect(isPublishableCommitEmail(email), email).toBe(false);
    }
  });
});

// ---- the command, against a real repository -------------------------------------------

describe("pii-check, the command", () => {
  const script = fileURLToPath(new URL("../scripts/pii-check.ts", import.meta.url));
  const publicEmail = j("1+tester", "@", "users.noreply.github.com");
  const personalEmail = j("zelda", "@", "gmail.com");

  function repo(email = publicEmail): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-desk-pii-")));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
    git("init", "-q", "-b", "main");
    git("config", "user.email", email);
    git("config", "user.name", "Tester");
    git("config", "commit.gpgsign", "false");
    mkdirSync(join(dir, "src"));
    return dir;
  }
  const git = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] }).toString();
  const check = (dir: string, mode: string, stdin = "") => {
    const run = spawnSync(process.execPath, [script, mode], { cwd: dir, input: stdin, encoding: "utf8" });
    return { code: run.status, out: run.stdout + run.stderr };
  };
  const leak = () => `export const home = "${j("/Us", "ers/zelda/secret")}";\n`;

  it("passes a clean tree and fails one with a leak, naming file, line and rule", () => {
    const dir = repo();
    writeFileSync(join(dir, "src/ok.ts"), "export const a = 1;\n");
    expect(check(dir, "--all")).toMatchObject({ code: 0, out: expect.stringContaining("PII check passed") });
    writeFileSync(join(dir, "src/bad.ts"), `// header\n${leak()}`);
    const failed = check(dir, "--all");
    expect(failed.code).toBe(1);
    expect(failed.out).toContain("src/bad.ts");
    expect(failed.out).toContain("line 2:");
    expect(failed.out).toContain("home-path");
  }, 30_000);

  it("does not look inside ignored files, and does check untracked ones", () => {
    const dir = repo();
    writeFileSync(join(dir, ".gitignore"), "local/\n");
    mkdirSync(join(dir, "local"));
    writeFileSync(join(dir, "local/notes.ts"), leak());
    expect(check(dir, "--all").code).toBe(0);
    writeFileSync(join(dir, "src/untracked.ts"), leak());
    expect(check(dir, "--all").code).toBe(1);
  }, 30_000);

  it("checks a file's name as well as its contents", () => {
    const dir = repo();
    writeFileSync(join(dir, ".pii-denylist"), "secret-project\n");
    writeFileSync(join(dir, ".gitignore"), ".pii-denylist\n");
    writeFileSync(join(dir, "src/notes-secret-project.md"), "nothing personal in here\n");
    const failed = check(dir, "--all");
    expect(failed.code).toBe(1);
    expect(failed.out).toContain("in the file name");
  }, 30_000);

  it("--staged checks what will be committed, not what is on disk", () => {
    const dir = repo();
    writeFileSync(join(dir, "src/a.ts"), leak());
    git(dir, "add", "src/a.ts");
    writeFileSync(join(dir, "src/a.ts"), "export const a = 1;\n"); // fixed on disk, but the leak is still staged
    expect(check(dir, "--staged").code).toBe(1);
    git(dir, "add", "src/a.ts");
    expect(check(dir, "--staged").code).toBe(0);
    // And the other way round: a leak on disk that is not staged does not block an unrelated commit.
    writeFileSync(join(dir, "src/b.ts"), leak());
    expect(check(dir, "--staged").code).toBe(0);
  }, 30_000);

  it("--push refuses commits made with a personal email, and commits that add a leak, even one removed later", () => {
    const zero = "0".repeat(40);
    const push = (dir: string) => check(dir, "--push", `refs/heads/main ${git(dir, "rev-parse", "HEAD").trim()} refs/heads/main ${zero}\n`);

    const personal = repo(personalEmail);
    writeFileSync(join(personal, "src/a.ts"), "export const a = 1;\n");
    git(personal, "add", ".");
    git(personal, "commit", "-q", "-m", "first");
    const refused = push(personal);
    expect(refused.code).toBe(1);
    expect(refused.out).toContain("commit-email");

    const clean = repo();
    writeFileSync(join(clean, "src/a.ts"), "export const a = 1;\n");
    git(clean, "add", ".");
    git(clean, "commit", "-q", "-m", "first");
    expect(push(clean).code).toBe(0);

    // A leak committed and then deleted is still in the history that gets pushed.
    writeFileSync(join(clean, "src/b.ts"), leak());
    git(clean, "add", ".");
    git(clean, "commit", "-q", "-m", "add b");
    git(clean, "rm", "-q", "src/b.ts");
    git(clean, "commit", "-q", "-m", "remove b");
    expect(check(clean, "--all").code).toBe(0); // the tree is clean now…
    const history = push(clean);
    expect(history.code).toBe(1); // …the history is not
    expect(history.out).toContain("src/b.ts (in commit");
  }, 60_000);

  it("--history reads every added line, also after one that looks like a diff header, and in files with a space in the name", () => {
    const dir = repo();
    writeFileSync(join(dir, "src/a.ts"), `++ not a header\n--- nor this\n${leak()}`);
    writeFileSync(join(dir, "src/my notes.ts"), `// header\n${leak()}`);
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "first");
    const result = check(dir, "--history");
    expect(result.code).toBe(1);
    expect(result.out).toMatch(/src\/a\.ts \(in commit [0-9a-f]{7}\)\n\s+line 3:/);
    expect(result.out).toMatch(/src\/my notes\.ts \(in commit [0-9a-f]{7}\)\n\s+line 2:/);
  }, 30_000);

  it("--history checks what only a merge adds, once", () => {
    const dir = repo();
    writeFileSync(join(dir, "src/a.ts"), "export const a = 1;\n");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "first");
    git(dir, "checkout", "-q", "-b", "side");
    writeFileSync(join(dir, "src/b.ts"), "export const b = 1;\n");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "side");
    git(dir, "checkout", "-q", "main");
    writeFileSync(join(dir, "src/c.ts"), "export const c = 1;\n");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "main");
    git(dir, "merge", "-q", "--no-ff", "--no-commit", "side");
    expect(check(dir, "--history").code).toBe(0); // nothing wrong on either side
    writeFileSync(join(dir, "src/a.ts"), `export const a = 1;\n${leak()}`); // slipped in while merging
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "merge side");
    const result = check(dir, "--history");
    expect(result.code).toBe(1);
    expect(result.out).toMatch(/1 finding in 1 place/);
    expect(result.out).toMatch(/src\/a\.ts \(in commit [0-9a-f]{7}\)\n\s+line 2:/);
  }, 30_000);

  it("--history checks the names of files a commit adds or renames (an empty file too), not of those it removes", () => {
    const dir = repo();
    writeFileSync(join(dir, ".pii-denylist"), "secret-project\n");
    writeFileSync(join(dir, ".gitignore"), ".pii-denylist\n");
    writeFileSync(join(dir, "src/notes-secret-project.md"), "");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "first");
    const added = check(dir, "--history");
    expect(added.code).toBe(1);
    expect(added.out).toMatch(/1 finding in 1 place/);
    expect(added.out).toMatch(/src\/notes-secret-project\.md \(in commit [0-9a-f]{7}\)/);
    expect(added.out).toContain("in the file name");
    git(dir, "rm", "-q", "src/notes-secret-project.md");
    git(dir, "commit", "-q", "-m", "remove");
    expect(check(dir, "--history").out).toMatch(/1 finding in 1 place/); // the removal is no second finding

    const renamed = repo();
    writeFileSync(join(renamed, ".pii-denylist"), "secret-project\n");
    writeFileSync(join(renamed, ".gitignore"), ".pii-denylist\n");
    writeFileSync(join(renamed, "src/notes.md"), "nothing personal in here\n");
    git(renamed, "add", ".");
    git(renamed, "commit", "-q", "-m", "first");
    expect(check(renamed, "--history").code).toBe(0);
    git(renamed, "mv", "src/notes.md", "src/notes-secret-project.md");
    git(renamed, "commit", "-q", "-m", "rename");
    expect(check(renamed, "--history").out).toMatch(/src\/notes-secret-project\.md \(in commit [0-9a-f]{7}\)/);
  }, 60_000);

  it("--push checks commit messages too", () => {
    const dir = repo();
    writeFileSync(join(dir, "src/a.ts"), "export const a = 1;\n");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", `fix the path ${j("/Us", "ers/zelda/x")}`);
    const result = check(dir, "--push", `refs/heads/main ${git(dir, "rev-parse", "HEAD").trim()} refs/heads/main ${"0".repeat(40)}\n`);
    expect(result.code).toBe(1);
    expect(result.out).toMatch(/commit [0-9a-f]{7} message/);
  }, 30_000);

  it("refuses to run with an allowlist it cannot read, rather than allow everything or nothing by accident", () => {
    const dir = repo();
    writeFileSync(join(dir, "pii-allow.json"), '[{"rule":"email","pattern":"."}]');
    expect(check(dir, "--all")).toMatchObject({ code: 2, out: expect.stringContaining("reason") });
  }, 30_000);

  it("this repository itself passes", () => {
    const root = fileURLToPath(new URL("..", import.meta.url));
    expect(check(root, "--all")).toMatchObject({ code: 0 });
  }, 30_000);
});
