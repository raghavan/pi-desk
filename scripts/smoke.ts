/**
 * End-to-end smoke test against the REAL Pi and the real model.
 *
 *   npm run smoke
 *
 * Proves, through the same WebSocket the browser uses:
 *   1. a prompt streams back, the model's `read` call runs, and the run settles
 *   2. killing the Pi process is detected and reported as a crash
 *   3. "restart" resumes the same session (history and tool results are back,
 *      the model remembers)
 *   4. Stop interrupts a turn part-way
 *   5. the permission gate, with the real model asking for real tools:
 *        - a file write is held until answered; "deny" means no file appears
 *        - "allow once" lets exactly that write happen
 *        - a read outside the project asks whether to add the folder; "deny" means nothing is read
 *        - a command is shown in full before it runs; this script allows it
 *          only if it is exactly `echo smoke-test`
 *        - "allow for the session" covers the next file change without asking
 *        - Stop while a question is open: the call never runs, and is not recorded as denied
 *
 *   6. usage figures, a new session (with no grants carried over), the session
 *      list, switching back, and changing the thinking level
 *
 * Uses the model Pi starts with; `SMOKE_MODEL=provider/id npm run smoke` picks another.
 * Makes a handful of small model calls. Uses a temporary project folder and a
 * temporary session folder, so nothing is added to your real Pi sessions.
 */
import { spawn as nodeSpawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { crc32, deflateSync } from "node:zlib";
import type { ImageRef } from "../src/shared/images.ts";
import { join } from "node:path";
import { WebSocket } from "ws";
import { AgentHost } from "../src/server/agent-host.ts";
import { buildPiLaunch } from "../src/server/pi-launch.ts";
import { startWebServer } from "../src/server/web-server.ts";
import type { PermissionChoice } from "../src/shared/permission-wire.ts";
import type { ClientMsg, ServerMsg } from "../src/shared/protocol.ts";
import { appReducer } from "../src/shared/state/app-reducer.ts";
import type { AppState, AssistantItem, PermissionRequest } from "../src/shared/state/app-state.ts";

const projectDir = mkdtempSync(join(tmpdir(), "pi-desk-smoke-project-"));
const sessionDir = mkdtempSync(join(tmpdir(), "pi-desk-smoke-sessions-"));
writeFileSync(join(projectDir, "notes.txt"), "apple\nkumquat\ncherry\n");
// Pi (the child) and the session listing (in this process) must look in the same temp folder.
process.env["PI_CODING_AGENT_SESSION_DIR"] = sessionDir;
const children: ChildProcess[] = [];

// A second folder, outside the project, to be added in the middle of the conversation.
const extraDir = realpathSync(mkdtempSync(join(tmpdir(), "pi-desk-smoke-extra-")));
writeFileSync(join(extraDir, "word.txt"), "persimmon\n");

const agent = new AgentHost({
  projectDir,
  foldersFile: join(mkdtempSync(join(tmpdir(), "pi-desk-smoke-private-")), "folders.json"),
  // Its own settings file: the check must not read or change the permissions you chose for your projects.
  permissionsFile: join(mkdtempSync(join(tmpdir(), "pi-desk-smoke-settings-")), "permissions.json"),
  launch: (resumeSessionFile) => {
    const launch = buildPiLaunch({ ephemeral: false, ...(resumeSessionFile ? { resumeSessionFile } : {}) });
    return { ...launch, env: { ...launch.env, PI_CODING_AGENT_SESSION_DIR: sessionDir } };
  },
  spawn: (command, args, options) => {
    const child = nodeSpawn(command, [...args], { ...options, stdio: ["pipe", "pipe", "pipe"] });
    children.push(child);
    return child;
  },
});
const web = await startWebServer({ port: 0, agent, clientDir: "/nonexistent", dev: false });
void agent.start();

// ---- a minimal browser stand-in -------------------------------------------
let state: AppState | null = null;
let deltas = 0;
/** How this stand-in for the user answers permission questions; each step sets its own. Default: refuse. */
let answer: (request: PermissionRequest) => PermissionChoice | null = () => "deny"; // null: leave the question open
const asked: PermissionRequest[] = [];
const waiters: Array<() => void> = [];
const ws = new WebSocket(`ws://127.0.0.1:${web.port}/ws`, {
  headers: { Origin: `http://127.0.0.1:${web.port}`, Cookie: `pidesk_${web.port}=${web.session}` },
});
ws.on("message", (data) => {
  const msg = JSON.parse(data.toString()) as ServerMsg;
  if (msg.kind === "snapshot") state = msg.state;
  else if (msg.kind === "action" && state) {
    if (msg.action.type === "pi_event" && msg.action.event.type === "message_update" && msg.action.event.assistantMessageEvent.type === "text_delta") deltas++;
    state = appReducer(state, msg.action);
    if (msg.action.type === "permission_requested") {
      const request = msg.action.request;
      asked.push(request);
      const choice = answer(request);
      if (choice !== null) ws.send(JSON.stringify({ kind: "permission", reqId: `p${asked.length}`, requestId: request.requestId, choice } satisfies ClientMsg));
    }
  } else if (msg.kind === "result" && !msg.ok) console.log(`   (server refused ${msg.reqId}: ${msg.error})`);
  for (const wake of waiters.splice(0)) wake();
});

async function until(what: string, test: (s: AppState) => boolean, timeoutMs = 90_000): Promise<AppState> {
  const deadline = Date.now() + timeoutMs;
  while (!(state && test(state))) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await Promise.race([new Promise<void>((r) => waiters.push(r)), new Promise((r) => setTimeout(r, 250))]);
  }
  return state;
}
let req = 0;
const send = (msg: Record<string, unknown>) => ws.send(JSON.stringify({ reqId: `s${++req}`, ...msg } as ClientMsg));
const lastAssistant = (s: AppState) => s.timeline.filter((it): it is AssistantItem => it.kind === "assistant").at(-1);
const textOf = (item: AssistantItem | undefined) => (item?.blocks ?? []).map((b) => (b.type === "text" ? b.text : "")).join("");
/** A PNG filled with one colour, written by hand (signature, header, one compressed block of pixels, end). */
function solidPng(width: number, height: number, rgb: readonly [number, number, number]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8 bits per channel, RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, () => [...rgb]).flat())]);
  const pixels = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0))]);
}

const check = (label: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  — ${detail}` : ""}`);
  if (!ok) process.exitCode = 1;
};

try {
  let s = await until("agent ready", (st) => st.agent.phase === "ready");
  check("agent starts and reports its model", s.session?.model !== undefined, `${s.session?.model?.provider}/${s.session?.model?.id}`);

  // Another model for this check, as `provider/id`: for when the usual one is out of quota.
  // A new session starts on Pi's usual model again, so this is called after each one.
  const wanted = process.env["SMOKE_MODEL"];
  const useWantedModel = async () => {
    if (!wanted) return;
    const slash = wanted.indexOf("/");
    send({ kind: "set_model", provider: wanted.slice(0, slash), modelId: wanted.slice(slash + 1) });
    s = await until(`the model to become ${wanted}`, (st) => `${st.session?.model?.provider}/${st.session?.model?.id}` === wanted, 15_000);
  };
  await useWantedModel();

  // 1. round trip, with a tool call in the middle
  send({ kind: "prompt", text: "Use the read tool on notes.txt, then reply with just its second line." });
  // A reply that is an error ends the check here, with the provider's words, instead of waiting out the clock.
  s = await until("first reply", (st) => st.run.phase === "idle" && (lastAssistant(st)?.status === "error" || (lastAssistant(st)?.status === "complete" && textOf(lastAssistant(st)) !== "")));
  const failed = lastAssistant(s);
  if (failed?.status === "error") throw new Error(`the model did not answer: ${failed.errorMessage ?? "no reason given"}. Nothing else was checked. Try another model: SMOKE_MODEL=provider/id npm run smoke`);
  const reads = () => Object.values(state?.tools ?? {}).filter((t) => t.name === "read");
  check("prompt streams back and the run settles", deltas > 0 && /kumquat/i.test(textOf(lastAssistant(s))), `${deltas} deltas, reply "${textOf(lastAssistant(s)).trim()}"`);
  check("the read tool ran and its result reached the UI state", reads()[0]?.status === "done" && reads()[0]?.output.includes("kumquat") === true, `${reads().length} read call(s), status ${reads()[0]?.status}`);
  const itemsBefore = s.timeline.length;

  // 2. crash
  children.at(-1)!.kill("SIGKILL");
  s = await until("crash detected", (st) => st.agent.phase === "crashed");
  check("killing Pi is reported as a crash", s.agent.phase === "crashed", s.agent.phase === "crashed" ? s.agent.detail : "");

  // 3. restart + resume
  send({ kind: "restart_agent" });
  s = await until("agent ready again", (st) => st.agent.phase === "ready");
  check(
    "restart restores the conversation and its tool results from the session file",
    s.timeline.filter((it) => it.kind !== "notice").length === itemsBefore && reads()[0]?.status === "done",
    `${s.timeline.length} items, ${Object.keys(s.tools).length} tool result(s), ${children.length} processes spawned`,
  );
  send({ kind: "prompt", text: "Which word did you just reply with? Answer with that one word." });
  s = await until("second reply", (st) => st.run.phase === "idle" && st.timeline.length > itemsBefore + 1 && lastAssistant(st)?.status === "complete");
  check("the resumed session still has its context", /kumquat/i.test(textOf(lastAssistant(s))), `reply "${textOf(lastAssistant(s)).trim()}"`);

  // 4. stop
  const before = deltas;
  send({ kind: "prompt", text: "Write the numbers from 1 to 500, one per line, no other text." });
  await until("some streamed output", () => deltas - before >= 5);
  send({ kind: "abort" });
  s = await until("run stopped", (st) => st.run.phase === "idle" && lastAssistant(st)?.status === "aborted");
  const partial = textOf(lastAssistant(s)).trim().split("\n").length;
  check("Stop interrupts the turn part-way", lastAssistant(s)?.status === "aborted" && s.run.phase === "idle" && partial < 500, `stopped after ${partial} lines`);

  // 5. the permission gate
  const runsOf = (name: string) => Object.values(state?.tools ?? {}).filter((t) => t.name === name);
  const ask = async (text: string) => {
    const items = state!.timeline.length;
    send({ kind: "prompt", text });
    return until(`a reply to: ${text.slice(0, 40)}`, (st) => st.run.phase === "idle" && st.timeline.length > items + 1 && lastAssistant(st)?.status !== "streaming");
  };
  const hello = join(projectDir, "hello.txt");

  // A file change in the project is not asked about: any question here is answered "deny", and the file must appear all the same.
  answer = () => "deny";
  let questions = asked.length;
  await ask("Use the write tool to create hello.txt containing exactly the two characters: hi");
  const write = runsOf("write").at(-1);
  check(
    "a file write in the project runs without a question",
    asked.length === questions && write?.status === "done" && write.permission === undefined && existsSync(hello) && readFileSync(hello, "utf8").trim() === "hi",
    `${asked.length - questions} question(s), tool ${write?.status}/${write?.permission}, file contents: ${existsSync(hello) ? JSON.stringify(readFileSync(hello, "utf8")) : "(no file)"}`,
  );

  questions = asked.length;
  await ask("Use the read tool on /etc/hosts and tell me its first line.");
  const outside = runsOf("read").at(-1);
  const outsideAsked = asked.slice(questions);
  check(
    "a read outside the project asks to add the folder, and 'deny' means nothing is read",
    outsideAsked.length >= 1 && outsideAsked.every((r) => r.kind === "folder" && r.choices?.includes("once") !== true) && outside?.status === "error" && outside.permission === "denied" && !outside.output.includes("localhost"),
    `${outsideAsked.length} question(s) of kind ${outsideAsked.map((r) => r.kind).join()}, tool ${outside?.status}/${outside?.permission}`,
  );

  // Allow a command only if it is exactly the one this script asked for.
  answer = (request) => (request.kind === "command" && request.command === "echo smoke-test" ? "once" : "deny");
  questions = asked.length;
  await ask("Use the bash tool to run exactly this command and nothing else: echo smoke-test");
  const echo = runsOf("bash").find((t) => t.permission === "once");
  check(
    "a command is shown in full before it runs, and runs once allowed",
    asked.slice(questions).some((r) => r.command === "echo smoke-test") && echo?.status === "done" && echo.output.includes("smoke-test"),
    `asked: ${JSON.stringify(asked.slice(questions).map((r) => r.command))}, output ${JSON.stringify(echo?.output.trim())}`,
  );

  answer = () => "deny"; // nothing here should be asked
  questions = asked.length;
  await ask("Use the edit tool to change hi to hello in hello.txt.");
  await ask("Use the write tool to create second.txt containing exactly: ok");
  const second = join(projectDir, "second.txt");
  check(
    "an edit and a second write run without a question too",
    asked.length === questions && runsOf("edit").at(-1)?.permission === undefined && existsSync(second) && readFileSync(hello, "utf8").trim() === "hello",
    `${asked.length - questions} question(s) for two changes; hello.txt = ${JSON.stringify(readFileSync(hello, "utf8").trim())}; second.txt exists: ${existsSync(second)}`,
  );

  // Stop while a question is open: the call must not run, and a stop is not a denial.
  // A command is used because commands are granted one by one: this one has not been allowed.
  answer = () => null;
  questions = asked.length;
  send({ kind: "prompt", text: "Use the bash tool to run exactly this command and nothing else: echo stop-test" });
  await until("an open question", (st) => st.permissions.length === 1);
  send({ kind: "abort" });
  s = await until("the run to stop", (st) => st.run.phase === "idle" && st.permissions.length === 0);
  const stopped = runsOf("bash").at(-1);
  check(
    "Stop on an open question: the call never runs and is not recorded as denied",
    asked.length === questions + 1 && asked.at(-1)?.command === "echo stop-test" && stopped?.permission === undefined && stopped?.status !== "done" && !stopped?.output.includes("stop-test\n") && s.run.phase === "idle" && s.run.lastAborted,
    `tool ${stopped?.status}/${stopped?.permission ?? "no decision"}, output ${JSON.stringify(stopped?.output.slice(0, 60))}`,
  );

  // 5b. auto-approve local: what stays on this Mac runs without a question, what reaches the internet is asked about
  if (s.permissionSetup.autoAvailable) {
    send({ kind: "set_permission_mode", mode: "auto-local" });
    await until("the mode to change", (st) => st.permissionSetup.mode === "auto-local");

    answer = () => "deny"; // any question here is a failure of the mode
    questions = asked.length;
    await ask("Use the bash tool to run exactly this command and nothing else: echo local-test > local.txt");
    const local = runsOf("bash").at(-1);
    const localFile = join(projectDir, "local.txt");
    check(
      "auto-approve local: a local command runs without a question",
      asked.length === questions && local?.permission === "local" && local.status === "done" && existsSync(localFile) && readFileSync(localFile, "utf8").trim() === "local-test",
      `${asked.length - questions} question(s), tool ${local?.status}/${local?.permission}, file exists: ${existsSync(localFile)}`,
    );

    // 192.0.2.1 is reserved for documentation: nothing is there. The sandbox must refuse the connection at once.
    questions = asked.length;
    await ask(`Use the bash tool to run exactly this command and nothing else: python3 -c "import socket; socket.create_connection(('192.0.2.1', 80), 3)"`);
    const offline = runsOf("bash").find((t) => t.permission === "local" && t !== local);
    // Told that the internet was off, the model may ask for it: that is a question about the internet, and it is denied here.
    const followUps = asked.slice(questions);
    check(
      "auto-approve local: that command has no internet, and the model is told how to ask for it",
      offline?.status === "error" && /not permitted/i.test(offline.output) && offline.output.includes("PI_DESK_INTERNET=1") && followUps.every((r) => r.kind === "internet" && r.command?.startsWith("PI_DESK_INTERNET=1 ")),
      `tool ${offline?.status}/${offline?.permission}, output ${JSON.stringify(offline?.output.replace(/\s+/g, " ").slice(-200))}, then asked: ${JSON.stringify(followUps.map((r) => `${r.kind}: ${r.command}`))}`,
    );

    questions = asked.length;
    await ask("Use the bash tool to run exactly this command and nothing else: curl -sS -m 4 http://192.0.2.1/");
    const internet = asked.slice(questions).find((r) => r.kind === "internet");
    check(
      "auto-approve local: a command that reaches the internet is asked about, and 'deny' means it does not run",
      internet?.command === "curl -sS -m 4 http://192.0.2.1/" && internet.names?.join() === "curl" && internet.choices?.join() === "once,project,all,deny" && runsOf("bash").at(-1)?.permission === "denied",
      `asked: ${JSON.stringify(internet?.command)} reaching ${JSON.stringify(internet?.names)}, offered ${internet?.choices?.join("/")}, tool ${runsOf("bash").at(-1)?.status}/${runsOf("bash").at(-1)?.permission}`,
    );

    send({ kind: "set_permission_mode", mode: "ask" });
    s = await until("the mode to change back", (st) => st.permissionSetup.mode === "ask");
  } else {
    console.log("   (auto-approve local is not available on this machine; skipped)");
  }

  // 6. sessions, usage, thinking level
  s = await until("usage figures", (st) => st.usage !== null && st.usage.tokens.total > 0);
  check("token and context figures arrive from Pi", s.usage !== null && s.usage.tokens.total > 0 && (s.usage.context?.window ?? 0) > 0, `${s.usage?.tokens.total} tokens, context ${s.usage?.context?.percent ?? "?"}% of ${s.usage?.context?.window}`);

  // A command allowed "for the session" runs again without a question in this session...
  answer = (request) => (request.kind === "command" && request.command === "echo grant-test" ? "session" : "deny");
  await ask("Use the bash tool to run exactly this command and nothing else: echo grant-test");
  questions = asked.length;
  await ask("Use the bash tool to run exactly that same command once more: echo grant-test");
  check("a command allowed for the session is not asked about again", asked.length === questions && runsOf("bash").at(-1)?.status === "done", `${asked.length - questions} question(s), tool ${runsOf("bash").at(-1)?.status}/${runsOf("bash").at(-1)?.permission}`);

  const firstSession = s.session?.sessionFile ?? "";
  const itemsInFirst = s.timeline.length;
  send({ kind: "new_session" });
  s = await until("a new session", (st) => st.session?.sessionFile !== firstSession && st.timeline.length === 0 && st.run.phase === "idle");
  check("a new session starts empty, with nothing granted", s.timeline.length === 0 && Object.keys(s.tools).length === 0 && s.session?.sessionFile !== firstSession, `session ${s.session?.sessionId?.slice(0, 8)}`);

  await useWantedModel();
  // ...and the grant from the first session must not carry over.
  answer = () => "deny";
  questions = asked.length;
  await ask("Use the bash tool to run exactly this command and nothing else: echo grant-test");
  check("a session grant does not carry over to another session", asked.length >= questions + 1 && asked.at(-1)?.command === "echo grant-test" && runsOf("bash").at(-1)?.permission === "denied", `${asked.length - questions} question(s) asked, tool ${runsOf("bash").at(-1)?.status}/${runsOf("bash").at(-1)?.permission}, reply "${textOf(lastAssistant(state!)).trim().slice(0, 80)}"`);

  const sessions = await agent.listSessions();
  check("both sessions are listed for this project, the current one marked", sessions.length === 2 && sessions.filter((x) => x.current).length === 1 && sessions.some((x) => x.path === firstSession), `${sessions.length} session(s)`);

  send({ kind: "switch_session", path: firstSession });
  s = await until("the first session again", (st) => st.session?.sessionFile === firstSession && st.timeline.length > 0);
  check("switching back restores the first conversation", s.timeline.length >= itemsInFirst - 1 && s.timeline.some((it) => it.kind === "user" && /kumquat|notes\.txt/.test(it.text)), `${s.timeline.length} items (had ${itemsInFirst})`);

  const levelBefore = s.session?.thinkingLevel;
  const target = levelBefore === "low" ? "medium" : "low";
  send({ kind: "set_thinking", level: target });
  s = await until("the thinking level to change", (st) => st.session?.thinkingLevel === target);
  check("the thinking level can be changed for the session", s.session?.thinkingLevel === target, `${levelBefore} → ${s.session?.thinkingLevel}`);

  // 7. An image: uploaded over HTTP, sent to Pi by reference, seen by the model, and never carried in the state.
  if (s.session?.model?.imageInput === false) {
    console.log("SKIP  image prompt  — the current model does not take images");
  } else {
    const picture = solidPng(96, 96, [255, 0, 0]);
    const here = { Origin: `http://127.0.0.1:${web.port}`, Cookie: `pidesk_${web.port}=${web.session}` };
    const uploaded = await fetch(`http://127.0.0.1:${web.port}/upload`, { method: "POST", body: new Uint8Array(picture), headers: here });
    const image = (await uploaded.json()) as ImageRef;
    const items = s.timeline.length;
    send({ kind: "prompt", text: "What single colour fills this image? Answer with one word and do not use any tools.", images: [image.ref] });
    s = await until("a reply about the image", (st) => st.run.phase === "idle" && st.timeline.length > items + 1 && lastAssistant(st)?.status !== "streaming");
    const mine = s.timeline.filter((it) => it.kind === "user").at(-1);
    const shown = mine?.kind === "user" ? (mine.images ?? []) : [];
    check("the model sees an attached image", /\bred\b/i.test(textOf(lastAssistant(s))), `reply "${textOf(lastAssistant(s)).trim().slice(0, 60)}"`);
    const served = await fetch(`http://127.0.0.1:${web.port}/blob/${shown[0]?.ref ?? "none"}`, { headers: here });
    check(
      "the message shows the image by reference, and no image data is in the state",
      shown.length === 1 && served.ok && !JSON.stringify(s).includes(picture.toString("base64").slice(0, 60)),
      `${shown.length} image(s) on the message, ${shown[0]?.ref === image.ref ? "the same bytes Pi was given" : "re-encoded by Pi"}`,
    );
  }

  // 8. A folder added in the middle of the conversation: asked about before, readable after, and Pi is told.
  {
    const wordFile = join(extraDir, "word.txt");
    const deniedReads = () => Object.values(state!.tools).filter((t) => t.name === "read" && t.permission === "denied").length;
    const folderQuestions = (from: number) => asked.slice(from).filter((r) => r.kind === "folder" && r.folder !== undefined && extraDir.startsWith(r.folder)).length;
    answer = () => "deny";
    questions = asked.length;
    const deniedBefore = deniedReads();
    await ask(`Use the read tool on ${wordFile} and tell me the word in it. If the tool refuses, say REFUSED and do nothing else.`);
    check("a file in a folder that is not added: the user is asked to add the folder, and 'deny' keeps it closed", deniedReads() === deniedBefore + 1 && folderQuestions(questions) === 1 && asked.length === questions + 1 && !/persimmon/i.test(textOf(lastAssistant(state!))), `${deniedReads() - deniedBefore} denied read(s), ${asked.length - questions} question(s)`);
    questions = asked.length;

    send({ kind: "add_folder", path: extraDir });
    s = await until("the folder to be added", (st) => st.folders.includes(extraDir));
    const items = s.timeline.length;
    send({ kind: "prompt", text: "I have added that folder. Read the file again with the read tool and reply with only the word in it." });
    s = await until("a reply after the folder was added", (st) => st.run.phase === "idle" && st.timeline.length > items + 1 && lastAssistant(st)?.status !== "streaming");
    const told = s.timeline.filter((it) => it.kind === "user").at(-1);
    check(
      "once the folder is added, Pi reads there without a question, and was told about it",
      /persimmon/i.test(textOf(lastAssistant(s))) && asked.length === questions && told?.kind === "user" && (told.note ?? "").startsWith("[Folders added to this conversation: ") && !told.text.startsWith("["),
      `reply "${textOf(lastAssistant(s)).trim().slice(0, 40)}", ${asked.length - questions} question(s), note ${JSON.stringify((told?.kind === "user" ? told.note : undefined)?.slice(0, 50))}`,
    );

    send({ kind: "remove_folder", path: extraDir });
    s = await until("the folder to be removed", (st) => st.folders.length === 0);
    const deniedAfter = deniedReads();
    await ask(`Read ${wordFile} once more with the read tool. If the tool refuses, say REFUSED and do nothing else.`);
    check("once the folder is removed, the same read is asked about and refused again", deniedReads() === deniedAfter + 1 && folderQuestions(questions) === 1, `${deniedReads() - deniedAfter} denied read(s), ${asked.length - questions} question(s)`);

    // Answering "allow folder" adds the folder and lets that same call through.
    answer = (request) => (request.kind === "folder" ? "folder" : "deny");
    await ask(`Read ${wordFile} with the read tool one last time and reply with only the word in it.`);
    check("answering 'allow folder' adds the folder and the read goes through", /persimmon/i.test(textOf(lastAssistant(state!))) && state!.folders.some((f) => extraDir.startsWith(f)), `reply "${textOf(lastAssistant(state!)).trim().slice(0, 40)}", folders ${state!.folders.length}`);
  }
} catch (err) {
  check((err as Error).message, false);
  const st = state as AppState | null;
  if (st?.agent.phase === "crashed") console.log(st.agent.stderrTail);
} finally {
  ws.close();
  await agent.stop();
  await web.close();
}
