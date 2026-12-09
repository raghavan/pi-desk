/**
 * The PII check: stops personal and machine-specific data from being committed
 * or pushed.
 *
 *   npm run check:pii                 every file git would track
 *   node scripts/pii-check.ts --staged    what is about to be committed  (pre-commit hook)
 *   node scripts/pii-check.ts --push      the commits about to be pushed (pre-push hook; reads git's stdin)
 *   node scripts/pii-check.ts --history   every commit of every branch   (run before making the repository public)
 *
 * It checks file contents and file names, and for commits also the author and
 * committer email and the commit message. The rules are in `scripts/pii/rules.ts`.
 * When `gitleaks` is installed it is run as well, for keys and tokens.
 *
 * What is meant to be there goes in `pii-allow.json` with a reason. Private
 * words of your own (project names, an employer) go in `.pii-denylist`, which
 * is never committed.
 *
 * Exit code: 0 clean, 1 findings, 2 the check itself could not run.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { collectIdentity } from "./pii/identity.ts";
import { isPublishableCommitEmail, parseAllowList, scanText } from "./pii/rules.ts";
import type { AllowEntry, Finding, IdentityTerm } from "./pii/rules.ts";

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const ZERO_SHA = /^0+$/;

interface Located extends Finding {
  /** Where: a file path, or "commit abc1234" for commit metadata. */
  where: string;
}

function git(args: string[], input?: string): Buffer {
  return execFileSync("git", args, { maxBuffer: 512 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"], ...(input !== undefined ? { input } : {}) });
}

function inRepository(): boolean {
  try {
    return git(["rev-parse", "--is-inside-work-tree"]).toString().trim() === "true";
  } catch {
    return false;
  }
}

function isBinary(bytes: Buffer): boolean {
  return bytes.subarray(0, 8192).includes(0);
}

// ---- configuration ----------------------------------------------------------------

function loadAllowList(): AllowEntry[] {
  if (!existsSync("pii-allow.json")) return [];
  try {
    return parseAllowList(readFileSync("pii-allow.json", "utf8"));
  } catch (err) {
    console.error(`pii-check: pii-allow.json is not usable: ${(err as Error).message}`);
    process.exit(2);
  }
}

function loadDenylist(): string[] {
  if (!existsSync(".pii-denylist")) return [];
  return readFileSync(".pii-denylist", "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

// ---- what to scan ---------------------------------------------------------------------

/** Every file git would track: tracked, plus untracked and not ignored. Outside a repository, a walk. */
function allFiles(): string[] {
  if (inRepository()) return git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).toString().split("\0").filter(Boolean);
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      // Outside a repository there are no ignore rules to follow, so the usual local-only things are named here.
      if (["node_modules", "dist", ".git", ".claude", ".pii-denylist"].includes(entry.name)) continue;
      const path = dir === "." ? entry.name : `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) files.push(path);
    }
  };
  walk(".");
  return files;
}

class Scanner {
  readonly found: Located[] = [];
  suppressed = 0;
  scanned = 0;
  private readonly identity: IdentityTerm[] = collectIdentity();
  private readonly denylist = loadDenylist();
  private readonly allow = loadAllowList();

  /** Scan text that belongs to `file`. `where` is how the finding is reported; `lineOffset` shifts line numbers. */
  text(text: string, file: string, where = file, lineOffset = 0): void {
    const result = scanText(text, { file, identity: this.identity, denylist: this.denylist, allow: this.allow });
    this.suppressed += result.suppressed;
    for (const finding of result.findings) this.found.push({ ...finding, line: finding.line + lineOffset, where });
  }

  /** The name can leak as much as the contents ("notes-for-<name>.md"). */
  name(path: string, where = path): void {
    for (const finding of scanText(path, { file: path, identity: this.identity, denylist: this.denylist, allow: this.allow }).findings) {
      this.found.push({ ...finding, line: 0, where, message: `${finding.message} (in the file name)` });
    }
  }

  file(path: string, bytes: Buffer): void {
    this.scanned++;
    this.name(path);
    if (bytes.length > MAX_FILE_BYTES || isBinary(bytes)) return;
    this.text(bytes.toString("utf8"), path);
  }

  /** Commits: who made them, what the message says, and every line they add. */
  commits(revs: string[]): void {
    const SEP = "\x00";
    const END = "\x01";
    // In the format the separators are written as git's own escapes (%x00): an
    // argument to a program cannot itself contain a NUL byte.
    const log = git(["log", "--format=%H%x00%an%x00%ae%x00%cn%x00%ce%x00%B%x01", ...revs]).toString();
    for (const record of log.split(END)) {
      const [sha = "", authorName = "", authorEmail = "", committerName = "", committerEmail = "", message = ""] = record.replace(/^\n/, "").split(SEP);
      if (sha === "") continue;
      const where = `commit ${sha.slice(0, 7)}`;
      for (const [role, email] of [["author", authorEmail], ["committer", committerEmail]] as const) {
        if (!isPublishableCommitEmail(email)) {
          this.found.push({ rule: "commit-email", line: 0, column: 0, match: email, where, message: `the ${role} email of this commit is a personal address; it becomes public with the commit. Set a no-reply address here (git config user.email <id>+<login>@users.noreply.github.com) and redo the commit (git commit --amend --reset-author --no-edit)` });
        }
      }
      // Names are your public choice on GitHub and are left alone; the message is scanned like a file.
      void authorName;
      void committerName;
      this.text(message, `${where} message`, `${where} message`);
    }

    // Added lines only: what a commit removes is not published by it.
    // "--cc": a merge is shown too, by the lines it has that neither side had (git shows nothing for a merge otherwise).
    // "core.quotePath=false": a name with letters beyond ASCII is written as it is, not in escapes.
    const patch = git(["-c", "core.quotePath=false", "log", "-p", "--cc", "--no-color", "--no-ext-diff", "--unified=0", "--format=commit %H", ...revs]).toString();
    let sha = "";
    let file = "";
    let line = 0;
    // A file's part starts with header rows ("diff …", "+++ b/<file>") and goes on, from its first "@@", with content
    // rows. Which of the two a row is has to be known: an added line "++ x" is the row "+++ x", just like a header.
    let header = false;
    let columns = 1; // how many marker characters start a content row: one, or in a merge one for each side
    let named = ""; // a file whose name is still to be checked, once it is known that the commit keeps the file
    const checkName = () => {
      if (named !== "") this.name(named, `${named} (in commit ${sha})`);
      named = "";
    };
    for (const row of patch.split("\n")) {
      if (row === "") continue; // between a commit and its first file; an added empty line is the row "+"
      if (header || !/^[-+ \\]/.test(row)) {
        // Not a content row: those start with a marker (or "\ No newline at end of file").
        if (row.startsWith("commit ")) {
          checkName();
          sha = row.slice(7, 14);
          file = "";
          continue;
        }
        if (row.startsWith("diff ")) {
          checkName();
          header = true;
          file = "";
          // "diff --git a/<name> b/<name>", or for a merge "diff --cc <name>". A file added empty has no "+++" row, so the name is read here.
          const pair = /^diff --git a\/(.+) b\/\1$/.exec(row);
          named = pair?.[1] ?? /^diff --(?:cc|combined) (.+)$/.exec(row)?.[1] ?? "";
          continue;
        }
      }
      if (header) {
        if (row.startsWith("@@")) {
          header = false;
          columns = (/^@+/.exec(row)?.[0].length ?? 2) - 1;
          line = Number(/\+(\d+)/.exec(row)?.[1] ?? 1) - 1;
          checkName();
        } else if (row.startsWith("+++ ")) file = row.startsWith("+++ b/") ? row.slice(6).replace(/\t$/, "") : ""; // git ends a name that has a space with a tab
        else if (row.startsWith("rename to ") || row.startsWith("copy to ")) named = row.slice(row.indexOf(" to ") + 4);
        else if (row.startsWith("deleted file mode")) named = ""; // the commit removes it: its name was checked where it was added
        continue;
      }
      if (row.startsWith("@@")) {
        columns = (/^@+/.exec(row)?.[0].length ?? 2) - 1;
        line = Number(/\+(\d+)/.exec(row)?.[1] ?? 1) - 1;
        continue;
      }
      const marks = row.slice(0, columns);
      if (file === "" || marks.includes("-") || marks.startsWith("\\")) continue; // a removed line is not in the file
      line++;
      if (!marks.includes("+")) continue; // in a merge: a line both sides had
      this.scanned++;
      this.text(row.slice(columns), file, `${file} (in commit ${sha})`, line - 1);
    }
    checkName();
  }
}

// ---- gitleaks, when installed ---------------------------------------------------------

function gitleaks(args: string[]): boolean {
  const probe = spawnSync("gitleaks", ["version"], { stdio: "ignore" });
  if (probe.error) {
    console.log("  (gitleaks is not installed, so only this check's own key patterns were applied: brew install gitleaks)");
    return true;
  }
  // Quiet unless it finds something; what it finds is shown with the secret itself blanked out.
  const run = spawnSync("gitleaks", [...args, "--no-banner", "--redact", "--log-level", "warn", "--exit-code", "1"], { stdio: ["ignore", "inherit", "inherit"] });
  return run.status === 0;
}

// ---- main -----------------------------------------------------------------------------

const mode = process.argv.find((arg) => arg.startsWith("--")) ?? "--all";
const scanner = new Scanner();
let secretsClean = true;

try {
  if (mode === "--all") {
    for (const path of allFiles()) {
      if (!existsSync(path) || !statSync(path).isFile()) continue; // deleted but still in the index
      scanner.file(path, readFileSync(path));
    }
  } else if (mode === "--staged") {
    const staged = git(["diff", "--cached", "--name-only", "-z", "--diff-filter=ACMR"]).toString().split("\0").filter(Boolean);
    // The staged content, not the file on disk: that is what the commit will contain.
    for (const path of staged) scanner.file(path, git(["show", `:${path}`]));
    if (staged.length > 0) secretsClean = gitleaks(["git", "--pre-commit", "--staged"]);
  } else if (mode === "--push") {
    // git gives a pre-push hook one line per ref: <local ref> <local sha> <remote ref> <remote sha>
    for (const row of readFileSync(0, "utf8").split("\n")) {
      const [, localSha = "", , remoteSha = ""] = row.trim().split(/\s+/);
      if (localSha === "" || ZERO_SHA.test(localSha)) continue; // a branch being deleted
      // A new branch: everything it has that no remote has yet.
      const revs = ZERO_SHA.test(remoteSha) ? [localSha, "--not", "--remotes"] : [`${remoteSha}..${localSha}`];
      scanner.commits(revs);
      secretsClean = gitleaks(["git", `--log-opts=${revs.join(" ")}`]) && secretsClean;
    }
  } else if (mode === "--history") {
    scanner.commits(["--all"]);
    secretsClean = gitleaks(["git", "--log-opts=--all"]);
  } else {
    console.error(`pii-check: unknown option ${mode}. Use --all, --staged, --push or --history.`);
    process.exit(2);
  }
} catch (err) {
  console.error(`pii-check could not run: ${(err as Error).message}`);
  process.exit(2);
}

const label = { "--all": "files", "--staged": "staged files", "--push": "added lines", "--history": "added lines" }[mode] ?? "items";
if (scanner.found.length === 0 && secretsClean) {
  console.log(`PII check passed: ${scanner.scanned} ${label} scanned${scanner.suppressed > 0 ? `, ${scanner.suppressed} silenced on their own line` : ""}.`);
  process.exit(0);
}

const byPlace = new Map<string, Located[]>();
for (const finding of scanner.found) byPlace.set(finding.where, [...(byPlace.get(finding.where) ?? []), finding]);
console.error(`\nPII check failed: ${scanner.found.length} finding${scanner.found.length === 1 ? "" : "s"} in ${byPlace.size} place${byPlace.size === 1 ? "" : "s"}${secretsClean ? "" : ", and gitleaks found keys or tokens (above)"}.\n`);
for (const [where, findings] of byPlace) {
  console.error(where);
  for (const f of findings.slice(0, 20)) {
    const shown = f.match.length > 70 ? `${f.match.slice(0, 67)}…` : f.match;
    console.error(`  ${f.line > 0 ? `line ${f.line}: ` : ""}${shown}\n      ${f.rule}: ${f.message}`);
  }
  if (findings.length > 20) console.error(`  … and ${findings.length - 20} more here`);
}
console.error(`
What to do with a finding:
  - Remove it, or replace it with a placeholder (a home folder named "me", an address at example.com).
  - If it is meant to be published, record it in pii-allow.json with a reason.
  - For a single line, end the line with a comment containing "pii-ok: <reason>" (a key or token is not silenced that way).
`);
process.exit(1);
