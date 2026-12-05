/**
 * Dev tool: build the recording that `npm run demo` replays.
 *
 *   node scripts/make-demo-fixture.ts
 *
 * No model is involved. The tool *results* are real: this script runs Pi's own
 * `edit`, `bash` and `write` tool code on sample files in a temp folder and
 * records what it reports, including bash's live output snapshots. The model
 * messages around them are written by hand, in the shape Pi emits (compare
 * `test/fixtures/tools-run.jsonl`, which is a real recording).
 *
 * The demo lets the diff, live output and permission views be seen and tested
 * without a model and without anything running on this machine.
 */
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createBashTool, createEditTool, createWriteTool } from "@earendil-works/pi-coding-agent";

interface ToolResult {
  content: unknown[];
  details?: unknown;
  /** Set by a tool that ran but reports a failure (bash with a non-zero exit code). */
  isError?: boolean;
}
type Execute = (id: string, args: unknown, signal?: AbortSignal, onUpdate?: (partial: ToolResult) => void) => Promise<ToolResult>;
const tool = (t: unknown): Execute => (t as { execute: Execute }).execute.bind(t);

const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-desk-demo-")));
writeFileSync(
  join(cwd, "greet.js"),
  'export const DEFAULT = "world";\n\nexport function greet(name) {\n  return "Hello, " + name;\n}\n\nexport function shout(name) {\n  return greet(name).toUpperCase();\n}\n',
);

const records: unknown[] = [];
const emit = (record: Record<string, unknown>) => records.push(record);
let clock = 1_800_000_000_000;
let callNo = 0;
const messages: unknown[] = [];

function assistant(text: string, call?: { name: string; args: Record<string, unknown> }): string {
  const timestamp = (clock += 1000);
  const id = call ? `call_demo_${++callNo}` : "";
  const content: unknown[] = [];
  const base = { role: "assistant", api: "demo", provider: "demo", model: "recorded", timestamp };
  const usage = {};
  const partial = () => ({ ...base, content: structuredClone(content), stopReason: "pending" });
  const update = (assistantMessageEvent: Record<string, unknown>) => emit({ type: "message_update", usage, assistantMessageEvent });

  emit({ type: "turn_start" });
  emit({ type: "message_start", message: partial() });
  if (text !== "") {
    const index = content.length;
    content.push({ type: "text", text: "" });
    update({ type: "text_start", contentIndex: index });
    for (const delta of text.match(/\S+\s*/g) ?? []) {
      (content[index] as { text: string }).text += delta;
      update({ type: "text_delta", contentIndex: index, delta });
    }
    update({ type: "text_end", contentIndex: index, content: text });
  }
  if (call) {
    const index = content.length;
    // Neutral path first: once the JSON is cut into deltas, no search can find it.
    const json = JSON.stringify(call.args).replaceAll(cwd, "/tmp/project");
    content.push({ type: "toolCall", id, name: call.name, arguments: {} });
    update({ type: "toolcall_start", contentIndex: index, id, toolName: call.name });
    for (let i = 0; i < json.length; i += 24) update({ type: "toolcall_delta", contentIndex: index, delta: json.slice(i, i + 24) });
    content[index] = { type: "toolCall", id, name: call.name, arguments: call.args };
    update({ type: "toolcall_end", contentIndex: index, toolCall: content[index] });
  }
  const message = { ...base, content, stopReason: call ? "toolUse" : "stop" };
  messages.push(message);
  emit({ type: "message_end", message });
  if (!call) emit({ type: "turn_end", message, toolResults: [] });
  return id;
}

async function runTool(name: string, execute: Execute, args: Record<string, unknown>, text: string): Promise<void> {
  const toolCallId = assistant(text, { name, args });
  emit({ type: "tool_execution_start", toolCallId, toolName: name, args });
  const started = performance.now();
  let result: ToolResult;
  let isError = false;
  try {
    const { isError: reportedError, ...rest } = await execute(toolCallId, args, undefined, (partialResult) =>
      emit({ type: "tool_execution_update", toolCallId, toolName: name, args, partialResult }),
    );
    result = rest;
    isError = reportedError === true;
  } catch (err) {
    // Pi's agent loop turns a thrown error into an error result the same way.
    isError = true;
    result = { content: [{ type: "text", text: (err as Error).message }] };
  }
  const durationMs = Math.round(performance.now() - started);
  emit({ type: "tool_execution_end", toolCallId, toolName: name, result, isError, durationMs });
  const message = { role: "toolResult", toolCallId, toolName: name, ...result, isError, durationMs, timestamp: (clock += 1000) };
  messages.push(message);
  emit({ type: "message_start", message });
  emit({ type: "message_end", message });
  emit({ type: "turn_end", message: messages[messages.length - 2], toolResults: [message] });
}

const user = { role: "user", content: [{ type: "text", text: "Make greet() fall back to DEFAULT, then run the checks." }], timestamp: (clock += 1000) };
messages.push(user);
emit({ type: "agent_start" });
emit({ type: "message_start", message: user });
emit({ type: "message_end", message: user });

await runTool(
  "edit",
  tool(createEditTool(cwd)),
  {
    path: join(cwd, "greet.js"),
    edits: [
      { oldText: '  return "Hello, " + name;', newText: "  const who = name ?? DEFAULT;\n  return `Hello, ${who}!`;" },
      { oldText: "  return greet(name).toUpperCase();", newText: "  return greet(name).toUpperCase().trimEnd();" },
    ],
  },
  "I'll make greet() use DEFAULT when no name is given.",
);
await runTool(
  "bash",
  tool(createBashTool(cwd)),
  { command: 'for i in $(seq 1 30); do echo "check $i of 30 ... ok"; sleep 0.1; done; echo "30 passed"' },
  "Now the checks.",
);
await runTool("bash", tool(createBashTool(cwd)), { command: 'echo "lint: greet.js:4 unexpected template literal" >&2; exit 3' }, "");
await runTool(
  "edit",
  tool(createEditTool(cwd)),
  { path: join(cwd, "greet.js"), edits: [{ oldText: "this text is not in the file", newText: "so the edit fails" }] },
  "",
);
await runTool(
  "write",
  tool(createWriteTool(cwd)),
  { path: join(cwd, "CHANGES.md"), content: "# Changes\n\n- greet() falls back to DEFAULT\n- shout() trims trailing space\n" },
  "",
);
assistant("Done: greet() now falls back to DEFAULT, 30 checks pass, and lint has one complaint about the template literal.");
emit({ type: "agent_end", messages, willRetry: false });
emit({ type: "agent_settled", aborted: false });

const out = fileURLToPath(new URL("../src/demo/edit-and-bash.jsonl", import.meta.url));
writeFileSync(out, records.map((r) => `${JSON.stringify(r).replaceAll(cwd, "/tmp/project")}\n`).join(""));
console.log(`wrote ${records.length} records -> ${out}`);
