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
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DECISION_STATUS_KEY, GATE_READY, GATE_STATUS_KEY, PERMISSION_CHOICES, encodeAsk, encodeDecision } from "../shared/permission-wire.ts";
import type { GateDecision } from "../shared/permission-wire.ts";
import { FOLDERS_FILE_ENV, readFolderList } from "./folder-list.ts";
import type { FolderList } from "./folder-list.ts";
import { evaluate } from "./policy.ts";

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
  /** Aborted when the user stops the run; dismisses an open question. */
  signal?: AbortSignal | undefined;
  ui: {
    select(title: string, options: string[], opts?: { signal?: AbortSignal }): Promise<string | undefined>;
    setStatus(key: string, text: string | undefined): void;
  };
  sessionManager: { getSessionId(): string };
}

export type GateResult = { block: true; reason: string } | undefined;

const DENIED = "The user denied permission for this call. Do not retry it or try to reach the same result another way. Tell the user what you wanted to do and ask how to proceed.";

/**
 * Build the handler. Standing grants live in this closure — in Pi's memory,
 * per session id — so they end when the Pi process ends and never touch disk.
 */
export function createGate(
  /** The folders the user added to this session; read afresh for every call, so a folder added mid-run counts at once. */
  foldersFor: (sessionId: string) => FolderList = (sessionId) => readFolderList(process.env[FOLDERS_FILE_ENV], sessionId),
): (event: GateEvent, ctx: GateContext) => Promise<GateResult> {
  const grantsBySession = new Map<string, Set<string>>();

  return async function gate(event, ctx) {
    const report = (decision: GateDecision) => {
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

      const verdict = evaluate(event.toolName, event.input, { cwd: ctx.cwd, ...foldersFor(sessionId) }, grants);
      if (verdict.action === "block") {
        report("blocked");
        return { block: true, reason: verdict.reason };
      }
      // Run the tool on exactly the path that was checked (see `resolveInProject`).
      if ("path" in verdict && verdict.path !== undefined && typeof event.input === "object" && event.input !== null) {
        (event.input as { path?: string }).path = verdict.path;
      }
      if (verdict.action === "allow") {
        if (verdict.standing) report("standing");
        return undefined;
      }

      if (!ctx.hasUI) {
        report("blocked");
        return { block: true, reason: "This call needs the user's permission and there is no way to ask." };
      }
      const question =
        verdict.kind === "change"
          ? encodeAsk({ toolCallId: event.toolCallId, toolName: event.toolName, kind: "change", path: verdict.path })
          : encodeAsk({ toolCallId: event.toolCallId, toolName: event.toolName, kind: "command", command: verdict.command });
      const answer = await ctx.ui.select(question, [...PERMISSION_CHOICES], ctx.signal ? { signal: ctx.signal } : {});

      if (answer === "once") {
        report("once");
        return undefined;
      }
      if (answer === "session") {
        grants.add(verdict.grant);
        report("session");
        return undefined;
      }
      if (answer === undefined && ctx.signal?.aborted) {
        // The user pressed Stop, which is not an answer to this question: no decision to report.
        return { block: true, reason: "The run was stopped before the user answered." };
      }
      // "deny", a dismissed dialog (undefined), or anything unexpected.
      report("denied");
      return { block: true, reason: DENIED };
    } catch (err) {
      report("blocked");
      return { block: true, reason: `Pi Desk's permission check failed, so the call was not run: ${(err as Error).message}` };
    }
  };
}

export default function permissionGate(pi: ExtensionAPI): void {
  const gate = createGate();
  pi.on("tool_call", (event, ctx) => gate(event, ctx));
  // Proof of life for the app, sent only after the handler above is registered.
  pi.on("session_start", (_event, ctx) => ctx.ui.setStatus(GATE_STATUS_KEY, GATE_READY));
}
