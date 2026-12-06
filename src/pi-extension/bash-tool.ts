/**
 * Pi Desk's `bash`: Pi's own, run the way the permission gate decided.
 *
 * The gate decides about a call before it runs (`permission-gate.ts`) and
 * leaves a plan here under the call's id: run it as Pi would, or run it with
 * the internet switched off. This tool runs a call only if it finds its plan.
 * So `bash` is behind two locks: the gate must let the call through, and the
 * tool refuses any call the gate did not see.
 *
 * Running "with the internet off" changes how the command is started, not the
 * command: Pi's spawn hook wraps it in the sandbox (`sandbox.ts`) and leaves
 * the credentials out of its environment. The call
 * the model made, and the one shown on the card, stay as written.
 *
 * When such a command fails in a way that reads like "no internet", the model
 * is told how to ask for it. It cannot switch the internet on itself: asking
 * leads to a question for the user.
 */
import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { INTERNET_MARKER } from "./internet.ts";
import { NO_INTERNET_HINT, looksLikeNoInternet, withoutSecrets, wrapForSandbox } from "./sandbox.ts";

/** How one allowed `bash` call is to be run. */
export interface BashPlan {
  /** The sandbox profile to run under, or `null` to run as Pi normally does. */
  profile: string | null;
}

const GUIDELINE = `Under Pi Desk, bash may run a command with internet access switched off. Commands that plainly use the internet (curl, git push, npm install) are put to the user first and need nothing from you. For any other command, only when it fails because it could not reach the internet, run it again with ${INTERNET_MARKER} in front of it; the user is then asked whether to allow it. Never add ${INTERNET_MARKER} to a command the user was already asked about: it had internet access, and failed for another reason.`;

const NOT_SEEN = "Pi Desk's permission gate did not see this call, so it was not run.";

export function registerBash(pi: Pick<ExtensionAPI, "registerTool" | "on">): { plan: (toolCallId: string, plan: BashPlan) => void } {
  const plans = new Map<string, BashPlan>();
  /** Calls running with the internet off, until their result is in. */
  const offline = new Set<string>();
  const base = createBashToolDefinition(process.cwd());

  pi.registerTool({
    ...base,
    promptGuidelines: [...(base.promptGuidelines ?? []), GUIDELINE],
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const plan = plans.get(toolCallId);
      plans.delete(toolCallId);
      if (!plan) throw new Error(NOT_SEEN);
      const profile = plan.profile;
      if (profile === null) return createBashToolDefinition(ctx.cwd).execute(toolCallId, params, signal, onUpdate, ctx);
      offline.add(toolCallId);
      // Nobody was asked about this command and it cannot use the internet: it gets no credentials either (see `withoutSecrets`).
      const sandboxed = createBashToolDefinition(ctx.cwd, { spawnHook: (spawn) => ({ ...spawn, command: wrapForSandbox(spawn.command, profile), env: withoutSecrets(spawn.env) }) });
      return sandboxed.execute(toolCallId, params, signal, onUpdate, ctx);
    },
  });

  pi.on("tool_result", (event) => {
    if (!offline.delete(event.toolCallId)) return undefined;
    const text = event.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
    if (!looksLikeNoInternet(text)) return undefined;
    return { content: [...event.content, { type: "text", text: NO_INTERNET_HINT }], ...(event.structuredContent === undefined ? {} : { structuredContent: event.structuredContent }) };
  });

  return { plan: (toolCallId, plan) => void plans.set(toolCallId, plan) };
}
