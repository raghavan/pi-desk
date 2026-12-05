/**
 * A stand-in for `pi --mode rpc` that replays a recording instead of calling a
 * model. Started by `npm run demo`.
 *
 * It speaks just enough of Pi's RPC protocol for the app to run unchanged:
 * the real transport, host, reducer and UI are all exercised, and only the
 * process at the far end is fake. Java analogy: WireMock standing in for a
 * downstream service — the client code under test is the real one.
 *
 * Nothing here touches files or runs commands: every tool result on screen was
 * recorded earlier (see `scripts/make-demo-fixture.ts`).
 *
 * It also plays the permission gate's part: before each recorded `edit`,
 * `write` or `bash` it asks, in the gate's own wire format, and waits for the
 * answer. "Allow" plays the recorded result; "deny" plays a refusal instead.
 * The policy itself (project folder, grants) is not imitated here — that is
 * `src/pi-extension/policy.ts`, tested on its own and against the real Pi.
 */
import { readFileSync } from "node:fs";
import { createJsonlFramer, serializeJsonLine } from "../server/transport/jsonl.ts";
import { DECISION_STATUS_KEY, GATE_READY, GATE_STATUS_KEY, PERMISSION_CHOICES, encodeAsk, encodeDecision } from "../shared/permission-wire.ts";
import type { GateDecision } from "../shared/permission-wire.ts";

type Json = Record<string, unknown>;

const file = process.argv[2];
if (!file) {
  console.error("usage: node recorded-pi.ts <recording.jsonl>");
  process.exit(2);
}
const recording = readFileSync(file, "utf8")
  .split("\n")
  .filter((line) => line !== "")
  .map((line) => JSON.parse(line) as Json);

/** 1 replays at a watchable speed; 0 replays as fast as possible (used by tests). */
const pace = Number(process.env["RECORDED_PI_PACE"] ?? "1");

/** Pause before each record, so the replay reads like a live run. */
function pauseBefore(record: Json): number {
  return basePause(record) * (Number.isFinite(pace) && pace >= 0 ? pace : 1);
}

function basePause(record: Json): number {
  switch (record["type"]) {
    case "message_update": {
      const kind = (record["assistantMessageEvent"] as Json | undefined)?.["type"];
      return kind === "text_delta" ? 35 : kind === "toolcall_delta" ? 12 : 0;
    }
    case "tool_execution_update":
      return 110;
    case "tool_execution_start":
    case "tool_execution_end":
      return 250;
    case "turn_start":
      return 400;
    default:
      return 0;
  }
}

function send(record: Json): void {
  process.stdout.write(serializeJsonLine(record));
}
function respond(command: Json, body: Json): void {
  send({ type: "response", id: command["id"], command: command["type"], ...body });
}

let runs = 0;
/** Identifies the replay in progress; `null` when idle. A stopped replay sees it has changed and ends. */
let current: symbol | null = null;
let timer: NodeJS.Timeout | undefined;

/**
 * Make one replay distinct from the previous one: tool call ids and message
 * timestamps identify things in the app, so reusing them would make a second
 * run overwrite the first on screen.
 */
function forRun(record: Json, run: number): Json {
  const text = JSON.stringify(record).replaceAll("call_demo_", `call_demo_r${run}_`);
  return JSON.parse(text, (key, value: unknown) =>
    key === "timestamp" && typeof value === "number" ? value + run * 1_000_000 : value,
  ) as Json;
}

function withPrompt(record: Json, prompt: string): Json {
  const message = record["message"] as Json | undefined;
  if (message?.["role"] !== "user") return record;
  return { ...record, message: { ...message, content: [{ type: "text", text: prompt }] } };
}

const NEEDS_PERMISSION: ReadonlySet<unknown> = new Set(["edit", "write", "bash"]);

/** The open question, if the replay is paused on one. */
let asking: { id: string; answer: (value: string | undefined) => void } | null = null;
/** "Allow for the session" answers given so far: "change", or "command:<text>". */
const sessionGrants = new Set<string>();
let dialogs = 0;

function ask(start: Json): Promise<GateDecision> {
  const toolCallId = String(start["toolCallId"]);
  const toolName = String(start["toolName"]);
  const args = (start["args"] ?? {}) as { path?: string; command?: string };
  const grant = toolName === "bash" ? `command:${args.command ?? ""}` : "change";
  if (sessionGrants.has(grant)) return Promise.resolve("standing");
  const question =
    toolName === "bash"
      ? encodeAsk({ toolCallId, toolName, kind: "command", command: args.command ?? "" })
      : encodeAsk({ toolCallId, toolName, kind: "change", path: args.path ?? "" });
  const id = `demo-dialog-${++dialogs}`;
  send({ type: "extension_ui_request", id, method: "select", title: question, options: [...PERMISSION_CHOICES] });
  return new Promise((resolve) => {
    asking = {
      id,
      answer: (value) => {
        asking = null;
        if (value === "session") sessionGrants.add(grant);
        resolve(value === "once" || value === "session" ? value : "denied");
      },
    };
  });
}

function play(prompt: string): void {
  const run = ++runs;
  const me = Symbol("replay");
  current = me;
  const records = recording.map((record) => withPrompt(forRun(record, run), prompt));
  let index = 0;
  /** While set, the recorded execution of this call is replaced by a refusal: it was denied. */
  let denied: string | null = null;

  const schedule = () => {
    if (current !== me) return;
    const after = records[index];
    if (after === undefined) current = null;
    else timer = setTimeout(() => void step(), pauseBefore(after));
  };

  const step = async () => {
    if (current !== me) return;
    const next = records[index++];
    if (next === undefined) return;
    const type = next["type"];
    const id = next["toolCallId"] ?? (next["message"] as Json | undefined)?.["toolCallId"];

    if (denied !== null && id === denied) {
      // Replace the recorded outcome with what a refusal looks like from Pi.
      // Recorded progress updates of a call that never ran are dropped.
      const content = [{ type: "text", text: "The user denied permission for this call." }];
      if (type === "tool_execution_end") send({ ...next, result: { content }, isError: true, durationMs: 0 });
      else if (type === "message_start" || type === "message_end") {
        const { details: _details, structuredContent: _structured, ...message } = next["message"] as Json;
        send({ ...next, message: { ...message, content, isError: true } });
        if (type === "message_end") denied = null;
      }
      // No pause: a refused call ends at once, it does not take the time the recorded one took.
      return void step();
    }

    send(next);
    if (type === "tool_execution_start" && NEEDS_PERMISSION.has(next["toolName"])) {
      const toolCallId = String(next["toolCallId"]);
      const decision = await ask(next); // the replay waits here, as Pi does
      if (current !== me) return; // stopped while waiting
      send({ type: "extension_ui_request", id: `demo-status-${++dialogs}`, method: "setStatus", statusKey: DECISION_STATUS_KEY, statusText: encodeDecision({ toolCallId, decision }) });
      if (decision === "denied") denied = toolCallId;
    }
    schedule();
  };
  timer = setTimeout(() => void step(), pace === 0 ? 0 : 150);
}

function onCommand(command: Json): void {
  switch (command["type"]) {
    case "get_state":
      return respond(command, {
        success: true,
        data: {
          model: { provider: "demo", id: "recording", name: "Recorded demo (no model)", contextWindow: 0 },
          thinkingLevel: "off",
          isStreaming: false,
          isCompacting: false,
          steeringMode: "all",
          followUpMode: "one-at-a-time",
          sessionId: "recorded-demo",
          autoCompactionEnabled: false,
          messageCount: 0,
          pendingMessageCount: 0,
        },
      });
    case "get_messages":
      return respond(command, { success: true, data: { messages: [] } });
    case "prompt":
      if (current !== null) return respond(command, { success: false, error: "The recording is still playing." });
      respond(command, { success: true, data: { disposition: "started" } });
      return play(typeof command["message"] === "string" ? command["message"] : "");
    case "abort":
      if (current !== null) {
        current = null;
        clearTimeout(timer);
        asking?.answer(undefined); // lets the waiting step finish; it sees it was stopped
        send({ type: "agent_end", messages: [], willRetry: false });
        send({ type: "agent_settled", aborted: true });
      }
      return respond(command, { success: true });
    case "extension_ui_response":
      // The answer to our question. Like Pi, no response is sent for it.
      if (asking !== null && asking.id === command["id"]) {
        asking.answer(command["cancelled"] === true ? undefined : (command["value"] as string | undefined));
      }
      return;
    default:
      return respond(command, { success: false, error: `"${String(command["type"])}" is not available in the recorded demo.` });
  }
}

const framer = createJsonlFramer({
  onLine(line) {
    if (line.trim() === "") return;
    try {
      onCommand(JSON.parse(line) as Json);
    } catch {
      // Not a command; real Pi would report a parse error. Nothing to do here.
    }
  },
});
// Announce the gate, as the real extension does when a session starts.
send({ type: "extension_ui_request", id: "demo-gate", method: "setStatus", statusKey: GATE_STATUS_KEY, statusText: GATE_READY });
process.stdin.on("data", (chunk: Buffer) => framer.push(chunk));
// Pi's documented shutdown request is "close stdin".
process.stdin.on("end", () => process.exit(0));
