/**
 * The rules of the PII check: what counts as personal or machine-specific
 * data in a file that is about to be committed. Pure functions over text, so
 * they are tested like any other code; `pii-check.ts` feeds them files.
 *
 * Two kinds of rule:
 *  - shapes anyone can recognise (an email address, a home folder path, an
 *    access token, an identifier from a model provider);
 *  - facts about *this* machine and person (your user name, your computer's
 *    name, your git name and email), read at check time and never written
 *    down here. A rule file that listed your name would itself be the leak.
 *
 * A finding is not a verdict. The check is deliberately strict; what is meant
 * to be there is recorded, with a reason, in `pii-allow.json` or on the line
 * itself (see `SUPPRESS`).
 */

export interface Finding {
  rule: string;
  /** 1-based. */
  line: number;
  column: number;
  /** The text that matched. */
  match: string;
  /** What it is, in words. */
  message: string;
}

/** A literal that identifies the person or the machine, and what it is ("your macOS user name"). */
export interface IdentityTerm {
  term: string;
  what: string;
}

export interface AllowEntry {
  /** Rule id, or "*" for any rule. */
  rule: string;
  /** Regular expression tested against the matched text. */
  pattern: string;
  /** Regular expression tested against the file path; any file when absent. */
  files?: string;
  /** Why this is fine. Required: an allowance nobody can explain should not exist. */
  reason: string;
}

export interface ScanContext {
  /** Path of the file, relative to the repository, with forward slashes. */
  file: string;
  identity: readonly IdentityTerm[];
  /** Private words that must not be published (project names, employers …), from the local denylist. */
  denylist: readonly string[];
  allow: readonly AllowEntry[];
}

export interface ScanResult {
  findings: Finding[];
  /** Findings silenced by a marker on their line. Counted, so silencing is visible. */
  suppressed: number;
}

/** Put this, followed by a reason, on a line to silence the check for that line. It does not silence the `secret` rule: see `scanText`. */
export const SUPPRESS = "pii-ok:";

interface Rule {
  id: string;
  message: string;
  pattern: RegExp;
  /** Return false to discard a match (a placeholder, a reserved range …). */
  keep?: (match: RegExpExecArray) => boolean;
  /** Skip this rule in machine-generated files where its shape occurs by chance. */
  skipGenerated?: boolean;
}

/** Names used in examples and docs that stand for "some user". */
const PLACEHOLDER_USERS: ReadonlySet<string> = new Set(["me", "you", "user", "username", "name", "yourname", "alice", "bob", "someone", "runner", "shared", "example"]);

const PLACEHOLDER_EMAIL_DOMAINS = /(?:^|\.)(?:example\.(?:com|org|net)|example|test|invalid|localhost|company\.com|users\.noreply\.github\.com)$/i;
/** Endings that make an "a@b.c" shape a file name: image and source files, not a domain anyone gets mail at. */
const FILE_EXTENSION = /\.(?:png|jpe?g|gif|svg|webp|icns|ico|pdf|tsx?|jsx?|json|css|html?|md)$/i;
/** Addresses that are roles, not people. */
const ROLE_ADDRESSES: ReadonlySet<string> = new Set(["noreply@anthropic.com", "git@github.com", "noreply@github.com"]);

function isPublicIp(text: string): boolean {
  const octets = text.split(".").map(Number);
  if (octets.length !== 4 || octets.some((n) => n > 255)) return false; // not an address at all
  const [a = 0, b = 0, c = 0] = octets;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false; // unspecified, private, loopback, multicast and reserved
  if (a === 169 && b === 254) return false; // link-local
  if (a === 172 && b >= 16 && b <= 31) return false; // private
  if (a === 192 && b === 168) return false; // private
  if ((a === 192 && b === 0 && c === 2) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)) return false; // reserved for documentation
  if (text === "1.1.1.1" || text === "8.8.8.8" || text === "8.8.4.4") return false; // public resolvers, not anyone's address
  return true;
}

const RULES: readonly Rule[] = [
  {
    id: "home-path",
    message: "a home folder path, which names a user of some machine",
    pattern: /(?:\/(?:Users|home)\/|[A-Za-z]:\\Users\\)([A-Za-z0-9._-]+)/g,
    keep: (m) => !PLACEHOLDER_USERS.has((m[1] ?? "").toLowerCase()),
  },
  {
    id: "machine-path",
    message: "a path that only exists on one machine (temp folder, app data, session folder)",
    pattern: /\/var\/folders\/[A-Za-z0-9_]{2}\/[A-Za-z0-9_]{6,}|scratch-workspaces|Application Support\/Claude|\/tmp\/claude-\d+/g,
  },
  {
    id: "email",
    message: "an email address",
    pattern: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g,
    keep: (m) =>
      !ROLE_ADDRESSES.has(m[0].toLowerCase()) &&
      !PLACEHOLDER_EMAIL_DOMAINS.test(m[0].slice(m[0].indexOf("@") + 1)) &&
      !FILE_EXTENSION.test(m[0]), // "icon@2x.png" is a file name, not an address
  },
  {
    id: "provider-id",
    message: "an identifier issued by a model provider, tied to the account that made the call",
    pattern: /\b(?:resp|msg|rs|fc|call|chatcmpl|cmpl|run|thread|asst|org|proj|sess|req)_[A-Za-z0-9]{20,}\b/g,
  },
  {
    id: "secret",
    message: "what looks like a key or access token",
    pattern:
      /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bgh[pousr]_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b|\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b|\bAKIA[0-9A-Z]{16}\b|\bxox[abprs]-[A-Za-z0-9-]{10,}\b|\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|\b[sr]k_live_[A-Za-z0-9]{16,}\b|\bAIza[A-Za-z0-9_-]{35,}|\bhf_[A-Za-z0-9]{30,}\b|\bglpat-[A-Za-z0-9_-]{20,}|\bnpm_[A-Za-z0-9]{36}\b/g, // the last five: Stripe, Google, Hugging Face, GitLab, npm
  },
  {
    id: "ip-address",
    message: "a public IP address",
    pattern: /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g,
    keep: (m) => isPublicIp(m[0]),
    skipGenerated: true,
  },
  {
    id: "phone",
    message: "what looks like a phone number",
    pattern: /(?<![\w.+/=])\+\d{1,3}[\s.-]?(?:\(\d{2,4}\)|\d{2,4})[\s.-]?\d{3,4}[\s.-]?\d{3,4}(?!\d)|\(\d{3}\)\s?\d{3}-\d{4}/g,
    keep: (m) => !/555[\s.-]?01\d\d/.test(m[0]), // the range set aside for fiction
    skipGenerated: true,
  },
];

export const RULE_IDS: readonly string[] = [...RULES.map((r) => r.id), "identity", "private-term"];

/** Files written by tools from public data, where numbers and base64 produce chance matches. */
function isGenerated(file: string): boolean {
  return /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/.test(file);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A literal as a whole word: not inside a longer run of letters or digits. Case is ignored. */
function wholeWord(term: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(term)}(?![A-Za-z0-9])`, "gi");
}

function allowed(entry: AllowEntry, rule: string, match: string, file: string): boolean {
  if (entry.rule !== "*" && entry.rule !== rule) return false;
  if (entry.files !== undefined && !new RegExp(entry.files).test(file)) return false;
  return new RegExp(entry.pattern).test(match);
}

export function scanText(text: string, context: ScanContext): ScanResult {
  const generated = isGenerated(context.file);
  const dynamic: Rule[] = [
    ...context.identity
      .filter(({ term }) => term.length >= 3)
      .map(({ term, what }): Rule => ({ id: "identity", message: what, pattern: wholeWord(term) })),
    ...context.denylist
      .filter((term) => term.length >= 3)
      .map((term): Rule => ({ id: "private-term", message: "a word on your private list (.pii-denylist)", pattern: wholeWord(term) })),
  ];
  const findings: Finding[] = [];
  let suppressed = 0;
  const lines = text.split("\n");
  for (const [index, line] of lines.entries()) {
    const silenced = line.includes(SUPPRESS);
    for (const rule of [...RULES, ...dynamic]) {
      if (generated && rule.skipGenerated) continue;
      rule.pattern.lastIndex = 0;
      for (let match = rule.pattern.exec(line); match !== null; match = rule.pattern.exec(line)) {
        if (match[0] === "") {
          rule.pattern.lastIndex++; // never loop on an empty match
          continue;
        }
        if (rule.keep && !rule.keep(match)) continue;
        if (context.allow.some((entry) => allowed(entry, rule.id, match[0], context.file))) continue;
        // A key or token is never silenced by a comment: the comment would publish it all the same.
        // (A made-up one in a test is written in pieces, or recorded in pii-allow.json with its reason.)
        if (silenced && rule.id !== "secret") {
          suppressed++;
          continue;
        }
        findings.push({ rule: rule.id, line: index + 1, column: match.index + 1, match: match[0], message: rule.message });
      }
    }
  }
  return { findings, suppressed };
}

/** May a commit carry this author or committer email? Only addresses that are not a person's inbox. */
export function isPublishableCommitEmail(email: string): boolean {
  return /@users\.noreply\.github\.com$/i.test(email) || ROLE_ADDRESSES.has(email.toLowerCase());
}

/** Check the shape of an allowlist file. Returns the entries, or throws with what is wrong. */
export function parseAllowList(json: string): AllowEntry[] {
  const value: unknown = JSON.parse(json);
  if (!Array.isArray(value)) throw new Error("the allowlist must be a JSON array");
  return value.map((entry: unknown, index) => {
    const e = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
    const { rule, pattern, files, reason } = e;
    if (typeof rule !== "string" || (rule !== "*" && !RULE_IDS.includes(rule))) throw new Error(`entry ${index + 1}: "rule" must be one of ${RULE_IDS.join(", ")} or "*"`);
    if (typeof pattern !== "string" || pattern === "") throw new Error(`entry ${index + 1}: "pattern" is required`);
    if (typeof reason !== "string" || reason.trim().length < 10) throw new Error(`entry ${index + 1}: "reason" is required (say why this is fine, in a sentence)`);
    if (files !== undefined && typeof files !== "string") throw new Error(`entry ${index + 1}: "files" must be a string`);
    new RegExp(pattern); // throws on a bad expression
    if (files !== undefined) new RegExp(files);
    return { rule, pattern, reason, ...(files !== undefined ? { files } : {}) };
  });
}
