/**
 * Dev tool: record Pi's raw stdout for one prompt, to use as a test fixture.
 *
 *   node scripts/record-fixture.ts <out.jsonl> "<prompt>" [--abort-after-deltas N]
 *
 * Runs Pi exactly as the app does (same tool allowlist and guard), with no
 * session file, in a temp folder holding two small sample files. Paths in the
 * recording are replaced with neutral ones. Makes real model calls.
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildPiLaunch } from "../src/server/pi-launch.ts";
import { createJsonlFramer, serializeJsonLine } from "../src/server/transport/jsonl.ts";

const [out, prompt, flag, n] = process.argv.slice(2);
if (!out || !prompt) {
  console.error('usage: node scripts/record-fixture.ts <out.jsonl> "<prompt>" [--abort-after-deltas N]');
  process.exit(2);
}
const abortAfter = flag === "--abort-after-deltas" ? Number(n) : Infinity;

const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-desk-fixture-")));
mkdirSync(join(cwd, "src"));
writeFileSync(join(cwd, "notes.txt"), "alpha\nbravo\ncharlie\n");
writeFileSync(join(cwd, "src", "greet.js"), 'export function greet(name) {\n  return "Hello, " + name;\n}\n');

const launch = buildPiLaunch({ ephemeral: true });
const child = spawn(launch.command, launch.args, { cwd, env: launch.env, stdio: ["pipe", "pipe", "inherit"] });

/**
 * Make the recording say nothing about this computer: neutral paths, and no
 * system prompt text (it lists your Pi skills; the app never reads it).
 */
function sanitize(line: string): string {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  const record: unknown = scrub(JSON.parse(line));
  return JSON.stringify(record).replaceAll(cwd, "/tmp/project").replaceAll(repoRoot, "/opt/pi-desk").replaceAll(homedir(), "/home/user");
}

/** Identifiers the provider issues (response, message and call ids). They are tied to the account that made the call. */
const PROVIDER_ID = /\b(resp|msg|rs|fc|call|chatcmpl|cmpl|run|thread|asst|org|proj|sess|req)_[A-Za-z0-9]{20,}\b/g;
/** Fields that carry provider-side state and are of no use to a test. */
const DROPPED_FIELDS: ReadonlySet<string> = new Set(["textSignature", "thinkingSignature", "responseId", "encryptedContent", "encrypted_content"]);
/** The same real id always becomes the same stand-in, so a tool call still matches its result. */
const standIns = new Map<string, string>();

/**
 * Make one record publishable: no system prompt text (it lists your Pi skills,
 * and appears on its own and again inside `agent_end.messages`), no provider
 * identifiers, no provider-side signatures. `npm run check:pii` fails on a
 * recording that still has any of these.
 */
function scrub(value: unknown): unknown {
  if (typeof value === "string") {
    return value.replace(PROVIDER_ID, (id, prefix: string) => {
      if (!standIns.has(id)) standIns.set(id, `${prefix}_fixture_${standIns.size + 1}`);
      return standIns.get(id) ?? id;
    });
  }
  if (Array.isArray(value)) return value.map(scrub);
  if (typeof value !== "object" || value === null) return value;
  const node = value as Record<string, unknown>;
  const isSystemPrompt = node["role"] === "system" && typeof node["sections"] === "object" && node["sections"] !== null;
  for (const key of Object.keys(node)) {
    if (DROPPED_FIELDS.has(key)) node[key] = "[omitted from fixture]";
    else if (key === "sections" && isSystemPrompt) node[key] = Object.fromEntries(Object.keys(node[key] as object).map((k) => [k, "[omitted from fixture]"]));
    else node[key] = scrub(node[key]);
  }
  return node;
}

const lines: string[] = [];
let deltas = 0;
let aborted = false;
const framer = createJsonlFramer({
  onLine(line) {
    lines.push(line);
    const record = JSON.parse(line) as { type?: string; assistantMessageEvent?: { type?: string } };
    if (record.type === "message_update" && record.assistantMessageEvent?.type === "text_delta") {
      deltas++;
      if (deltas >= abortAfter && !aborted) {
        aborted = true;
        child.stdin.write(serializeJsonLine({ id: "abort-1", type: "abort" }));
      }
    }
    if (record.type === "agent_settled") child.stdin.end();
  },
});
child.stdout.on("data", (chunk: Buffer) => framer.push(chunk));
child.on("exit", (code) => {
  writeFileSync(out, lines.map((l) => `${sanitize(l)}\n`).join(""));
  console.log(`recorded ${lines.length} records (${deltas} text deltas, exit ${code}) -> ${out}`);
});
child.stdin.write(serializeJsonLine({ id: "prompt-1", type: "prompt", message: prompt }));
setTimeout(() => {
  console.error("timed out");
  child.kill();
}, 120_000).unref();
