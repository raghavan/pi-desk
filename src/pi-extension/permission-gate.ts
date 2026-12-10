/**
 * The permission gate: a Pi extension, loaded into Pi's own process with
 * `pi --extension <this file>`.
 *
 * Pi fires `tool_call` after it has announced a tool call and before it runs
 * it. A handler that returns `{ block: true, reason }` stops the call, and the
 * model receives the reason as the tool's error result. This handler applies
 * the policy in `policy.ts` and, when the policy says "ask", puts the question
 * to the user through Pi's dialog channel and waits.
 *
 * Why the gate lives here and not in the web server: this is the one place
 * every tool call must pass on its way to execution, whatever asked for it.
 * The server only ever sees a call after Pi has decided to run it.
 * Java analogy: a servlet `Filter` (or a Spring `HandlerInterceptor`) —
 * `preHandle` returns false and the controller never runs.
 *
 * It fails closed. No UI, a cancelled dialog, an unexpected answer or an
 * exception in this code all end in "blocked".
 */
import { dirname } from "node:path";
import { THREAD_TOOLS_ENV } from "../shared/thread-tool-wire.ts";
import { registerThreadTools } from "./thread-tools.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DECISION_STATUS_KEY, DEFAULT_CHOICES, GATE_READY, GATE_STATUS_KEY, encodeAsk, encodeDecision } from "../shared/permission-wire.ts";
import type { GateDecision, PermissionAsk, PermissionChoice } from "../shared/permission-wire.ts";
import { registerBash } from "./bash-tool.ts";
import type { BashPlan } from "./bash-tool.ts";
import { FOLDERS_FILE_ENV, readFolderList } from "./folder-list.ts";
import { registerIntentTool } from "./intent-tool.ts";
import { KB_ROOT_ENV, registerKbTools } from "./kb-tools.ts";
import { WEB_SEARCH_KEYS_ENV, registerWebSearch } from "./web-search.ts";
import type { FolderList } from "./folder-list.ts";
import { PERMISSIONS_FILE_ENV, readPermissionSettings } from "./permission-settings.ts";
import type { PermissionSettings } from "./permission-settings.ts";
import { evaluate } from "./policy.ts";
import { registerPromptContext } from "./prompt-context.ts";
import { registerModelFallback } from "./model-fallback.ts";
import { SERVER_PORT_ENV, sandboxAvailable, sandboxProfile } from "./sandbox.ts";

/** The parts of Pi's event and context this gate uses. Tests pass plain objects of this shape. */
export interface GateEvent {
  toolCallId: string;
  toolName: string;
  /** The tool's arguments. Pi runs the tool with this object, so changing it changes what runs. */
  input: unknown;
}

export interface GateContext {
  cwd: string;
  hasUI: boolean;
  /**
   * Pi's mode (`ctx.mode`). The questions and reports below are encoded for Pi Desk, which runs Pi in RPC mode;
   * anywhere else (the terminal UI) nobody could read them, so the gate neither asks nor reports there.
   * Absent (tests) counts as RPC.
   */
  mode?: string;
  /** Aborted when the user stops the run; dismisses an open question. */
  signal?: AbortSignal | undefined;
  ui: {
    select(title: string, options: string[], opts?: { signal?: AbortSignal }): Promise<string | undefined>;
    setStatus(key: string, text: string | undefined): void;
  };
  sessionManager: {
    getSessionId(): string;
    /** The newest entry of the conversation. While a step's tools run, that is the assistant message that called them. Absent in tests. */
    getLeafEntry?(): unknown;
  };
}

/** What the gate needs from outside. Tests replace each; the defaults read what the server wrote. */
export interface GateOptions {
  /** The folders the user added to this session; read afresh for every call, so a folder added mid-run counts at once. */
  foldersFor?: (sessionId: string) => FolderList;
  /** The user's permission settings for the project in `cwd`, and where they are kept. Read afresh for every call too. */
  settingsFor?: (cwd: string) => { settings: PermissionSettings; sealed: string[] };
  /** Can a command be run with the internet off here? Without that, "auto-approve local" is not honoured. */
  canSandbox?: boolean;
  /** Can the server add a folder to the conversation? Only then is a path outside put to the user. Default: the server said where the list is. */
  canAddFolders?: boolean;
  /** Told how each `bash` call that may run is to be run. `bash` refuses a call this was not told about. */
  onBash?: (toolCallId: string, plan: BashPlan) => void;
}

export type GateResult = { block: true; reason: string } | undefined;

/** What the server told this process about itself, for the sandbox: the knowledge base and the server's own port. */
function ownPlaces(): { kbRoot?: string; serverPort?: number } {
  const kbRoot = process.env[KB_ROOT_ENV];
  const port = Number(process.env[SERVER_PORT_ENV]);
  return { ...(kbRoot !== undefined && kbRoot !== "" ? { kbRoot } : {}), ...(Number.isInteger(port) && port > 0 ? { serverPort: port } : {}) };
}

const DENIED = "The user denied permission for this call. Do not retry it or try to reach the same result another way. Tell the user what you wanted to do and ask how to proceed.";
/** A folder that was not allowed. Asked again, the user may say yes: running the call again is how they are asked. */
const folderDenied = (folder: string) =>
  `The user did not allow ${folder} in this conversation, so the call was not run. Do not try to reach it another way. Tell the user what you wanted to do there. If they then want to allow it, run the same call again: Pi Desk asks them again, with an "Allow folder" button.`;

/**
 * Build the handler. Standing grants live in this closure — in Pi's memory,
 * per session id — so they end when the Pi process ends and never touch disk.
 * What the user saved for good ("always allow") is in the settings file, which
 * the server writes; the gate only reads it.
 */
export function createGate(options: GateOptions = {}): (event: GateEvent, ctx: GateContext) => Promise<GateResult> {
  const foldersFor = options.foldersFor ?? ((sessionId: string) => readFolderList(process.env[FOLDERS_FILE_ENV], sessionId));
  const settingsFor =
    options.settingsFor ??
    ((cwd: string) => {
      const file = process.env[PERMISSIONS_FILE_ENV];
      return { settings: readPermissionSettings(file, cwd), sealed: file === undefined || file === "" ? [] : [dirname(file)] };
    });
  const canSandbox = options.canSandbox ?? sandboxAvailable();
  const canAddFolders = options.canAddFolders ?? Boolean(process.env[FOLDERS_FILE_ENV]);
  const grantsBySession = new Map<string, Set<string>>();
  /**
   * Calls already answered as part of a question about several commands, by tool call id: the exact command the
   * user saw, and what they said. A call runs under it only if its command is still that command. Used once.
   */
  const answered = new Map<string, { command: string; decision: GateDecision }>();
  /** Calls the user asked to decide one by one: each gets a question of its own. */
  const alone = new Set<string>();

  return async function gate(event, ctx) {
    const forPiDesk = ctx.mode === undefined || ctx.mode === "rpc";
    const report = (decision: GateDecision) => {
      if (!forPiDesk) return;
      try {
        ctx.ui.setStatus(DECISION_STATUS_KEY, encodeDecision({ toolCallId: event.toolCallId, decision }));
      } catch {
        // Reporting is for the user's benefit; it must never change the decision.
      }
    };
    try {
      const sessionId = ctx.sessionManager.getSessionId();
      let grants = grantsBySession.get(sessionId);
      if (!grants) grantsBySession.set(sessionId, (grants = new Set()));

      // A path outside is put to the user only where the answer can reach them and the server can add the folder.
      const offerFolders = canAddFolders && ctx.hasUI && forPiDesk;
      /** The policy's verdict, on the folders and settings as they are now: read afresh each time. */
      const decide = (toolName = event.toolName, input = event.input) => {
        const added = foldersFor(sessionId);
        const { settings, sealed: settingsSealed } = settingsFor(ctx.cwd);
        const sealed = [...added.sealed, ...settingsSealed];
        const auto = settings.mode === "auto-local" && canSandbox ? { auto: { saved: new Set([...settings.projectRules, ...settings.globalRules]) } } : {};
        const verdict = evaluate(toolName, input, { cwd: ctx.cwd, folders: added.folders, readOnly: added.readOnly ?? [], sealed, readAnywhere: settings.readAnywhere, offerFolders, ...auto }, grants);
        // Run the tool on exactly the path that was checked (see `resolveInProject`).
        if (input === event.input && verdict.action === "allow" && verdict.path !== undefined && typeof event.input === "object" && event.input !== null) {
          (event.input as { path?: string }).path = verdict.path;
        }
        // Where the file tools may change things without asking: the sandbox needs it (see `SandboxOptions.writable`).
        const closed = new Set(added.readOnly ?? []);
        return { verdict, sealed, writable: [ctx.cwd, ...added.folders.filter((folder) => !closed.has(folder))] };
      };
      const { verdict, sealed, writable } = decide();
      if (verdict.action === "block") {
        report("blocked");
        return { block: true, reason: verdict.reason };
      }
      /** Let the call run. A command is run with the internet off only when nobody was asked about it. */
      const run = (decision: GateDecision | null, offline = false): GateResult => {
        if (event.toolName === "bash") options.onBash?.(event.toolCallId, { profile: offline ? sandboxProfile({ sealed, writable, ...ownPlaces() }) : null });
        if (decision !== null) report(decision);
        return undefined;
      };
      if (verdict.action === "allow") {
        if (verdict.auto === "local") return run("local", true);
        if (verdict.auto === "saved") return run("saved");
        return run(verdict.standing ? "standing" : verdict.outside ? "outside" : null);
      }

      // Answered already, in a question about several commands that listed this one. The policy was asked again
      // above, so a block still blocks and nothing here widens what may run; this only spares a second question.
      const earlier = answered.get(event.toolCallId);
      answered.delete(event.toolCallId);
      if (earlier !== undefined && (verdict.kind === "command" || verdict.kind === "internet") && verdict.command === earlier.command) {
        if (earlier.decision === "denied") {
          report("denied");
          return { block: true, reason: DENIED };
        }
        return run(earlier.decision);
      }

      if (!ctx.hasUI || !forPiDesk) {
        report("blocked");
        return { block: true, reason: "This call needs the user's permission and there is no way to ask." };
      }
      const asking = { toolCallId: event.toolCallId, toolName: event.toolName };
      /**
       * The step's later commands that would get this same question: asked about together, so that a step with
       * four commands is one question and not four that look alike. Only commands whose answer means the same
       * thing: the same kind, and never one that can send things out, which is always asked about by itself.
       */
      const together: Array<{ toolCallId: string; command: string; rules: string[]; grant?: string }> = [];
      if ((verdict.kind === "command" || (verdict.kind === "internet" && !verdict.publish && verdict.rules.length > 0)) && !alone.has(event.toolCallId)) {
        for (const call of laterCalls(ctx.sessionManager.getLeafEntry?.(), event.toolCallId)) {
          if (together.length >= MAX_TOGETHER || call.name !== "bash" || answered.has(call.id)) continue;
          const other = decide("bash", call.input).verdict;
          if (other.action !== "ask" || other.kind !== verdict.kind) continue;
          if (other.kind === "internet" && (other.publish || other.rules.length === 0)) continue;
          if (other.kind === "command") together.push({ toolCallId: call.id, command: other.command, rules: [], grant: other.grant });
          else if (other.kind === "internet") together.push({ toolCallId: call.id, command: other.command, rules: other.rules });
        }
      }
      const also = together.length === 0 ? {} : { also: together.map((call) => call.command) };
      let ask: PermissionAsk;
      if (verdict.kind === "command") ask = { ...asking, kind: "command", command: verdict.command, ...also, ...(together.length === 0 ? {} : { choices: ["once", "session", "each", "deny"] as PermissionChoice[] }) };
      else if (verdict.kind === "folder") {
        // A change cannot be allowed by adding the folder for reading only, so that answer is offered for reads alone.
        ask = { ...asking, kind: "folder", path: verdict.path, folder: verdict.folder, choices: verdict.write ? ["folder", "deny"] : ["folder", "folder-read", "deny"] };
      } else {
        // An answer can be saved only when there is something to save, and never for a command that sends things out.
        const choices: PermissionChoice[] = verdict.publish || verdict.rules.length === 0 ? ["once", "deny"] : together.length > 0 ? ["once", "project", "all", "each", "deny"] : ["once", "project", "all", "deny"];
        // What "always" saves is every listed command's own rule: the server saves `rules` before it passes the answer on.
        const rules = [...new Set([...verdict.rules, ...together.flatMap((call) => call.rules)])];
        ask = { ...asking, kind: "internet", command: verdict.command, publish: verdict.publish, names: verdict.names, rules, ...also, choices };
      }
      const choices = ask.choices ?? DEFAULT_CHOICES;
      const answer = await ctx.ui.select(encodeAsk(ask), [...choices], ctx.signal ? { signal: ctx.signal } : {});
      const offered = choices.find((choice) => choice === answer);
      /** The answer was for the listed commands too: remember it for when their calls come. */
      const forAll = (decision: GateDecision) => {
        for (const call of together) answered.set(call.toolCallId, { command: call.command, decision });
      };

      if (offered === "each") {
        // One question each, starting with this call again. (`alone` stops the listed calls from being gathered up again.)
        alone.add(event.toolCallId);
        for (const call of together) alone.add(call.toolCallId);
        return await gate(event, ctx);
      }
      alone.delete(event.toolCallId);
      if (offered === "once") {
        forAll("once");
        return run("once");
      }
      if (offered === "session" && "grant" in verdict) {
        grants.add(verdict.grant);
        for (const call of together) if (call.grant !== undefined) grants.add(call.grant);
        forAll("session");
        return run("session");
      }
      // Saved by the server before it passed the answer on; the next call reads it from the settings file.
      if (offered === "project" || offered === "all") {
        forAll(offered);
        return run(offered);
      }
      if ((offered === "folder" || offered === "folder-read") && verdict.kind === "folder") {
        // The server added the folder before it passed the answer on. Nothing is taken on trust: the call is
        // checked again against the list as it now is, and runs only if the policy now allows it outright.
        const again = decide().verdict;
        if (again.action === "allow" && again.auto === undefined) return run(offered);
        report("blocked");
        return { block: true, reason: again.action === "block" ? again.reason : `The user allowed ${verdict.folder}, but Pi Desk could not add it to this conversation, so the call was not run. Tell the user; do not retry with another spelling of the path.` };
      }
      if (answer === undefined && ctx.signal?.aborted) {
        // The user pressed Stop, which is not an answer to this question: no decision to report.
        return { block: true, reason: "The run was stopped before the user answered." };
      }
      // "deny", a dismissed dialog (undefined), an answer that was not offered, or anything unexpected.
      // A plain "deny" of several commands denies them all; a dismissed dialog leaves the others to be asked about.
      if (offered === "deny") forAll("denied");
      report("denied");
      return { block: true, reason: verdict.kind === "folder" ? folderDenied(verdict.folder) : DENIED };
    } catch (err) {
      report("blocked");
      return { block: true, reason: `Pi Desk's permission check failed, so the call was not run: ${(err as Error).message}` };
    }
  };
}

/** How many other commands one question may list. More than this and the rest are asked about afterwards. */
const MAX_TOGETHER = 11;

/**
 * The tool calls that come after `toolCallId` in the assistant message `entry` holds. Empty if `entry` is not the
 * message that made this call (then nothing is known about the step, and each call is asked about by itself).
 */
function laterCalls(entry: unknown, toolCallId: string): Array<{ id: string; name: string; input: unknown }> {
  const message = (entry as { type?: unknown; message?: { role?: unknown; content?: unknown } } | undefined)?.message;
  if (message?.role !== "assistant" || !Array.isArray(message.content)) return [];
  const calls = (message.content as Array<{ type?: unknown; id?: unknown; name?: unknown; arguments?: unknown }>).flatMap((block) =>
    block?.type === "toolCall" && typeof block.id === "string" && typeof block.name === "string" ? [{ id: block.id, name: block.name, input: block.arguments }] : [],
  );
  const at = calls.findIndex((call) => call.id === toolCallId);
  return at === -1 ? [] : calls.slice(at + 1);
}

export default function permissionGate(pi: ExtensionAPI): void {
  // `bash` is replaced by one that runs a call only as the gate said to (see `bash-tool.ts`).
  const bash = registerBash(pi);
  // Looking things up in the knowledge base, when the server said where it is.
  const kbRoot = process.env[KB_ROOT_ENV];
  if (kbRoot !== undefined && kbRoot !== "") registerKbTools(pi, kbRoot);
  // Searching the web with Brave, when the server named the secrets file that holds the key.
  const webKeys = process.env[WEB_SEARCH_KEYS_ENV];
  if (webKeys !== undefined && webKeys !== "") registerWebSearch(pi, webKeys);
  // Keeping the thread's intent current; it only reports to Pi Desk.
  registerIntentTool(pi);
  if (process.env[THREAD_TOOLS_ENV] === "1") registerThreadTools(pi);
  const gate = createGate({ onBash: bash.plan });
  pi.on("tool_call", (event, ctx) => gate(event, ctx));
  // The note the server left for the next prompt (added folders, the thread's memory), as a context message.
  registerPromptContext(pi);
  registerModelFallback(pi);
  // Proof of life for the app, sent only after the handler above is registered.
  // Only in RPC mode, where Pi Desk reads it; anywhere else it would be a stray line in a status bar.
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode === "rpc") ctx.ui.setStatus(GATE_STATUS_KEY, GATE_READY);
  });
}
