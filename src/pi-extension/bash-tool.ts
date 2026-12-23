/**
 * Pi Desk's `bash`: Pi's own, run the way the permission gate decided.
 *
 * The gate decides about a call before it runs (`permission-gate.ts`) and
 * leaves a plan here under the call's id: run it as Pi would, or run it
 * without the user's logins. This tool runs a call only if it finds its plan.
 * So `bash` is behind two locks: the gate must let the call through, and the
 * tool refuses any call the gate did not see.
 *
 * Running "without logins" changes how the command is started, not the
 * command: Pi's spawn hook wraps it in the sandbox (`sandbox.ts`) and leaves
 * the credentials out of its environment. The call the model made, and the
 * one shown on the card, stay as written.
 *
 * When such a command fails in a way that reads like "needed a login", the
 * model is told how to ask for one. It cannot take the logins itself: asking
 * leads to a question for the user.
 *
 * A command that checks code (a test, a build) is run with the shell's
 * `pipefail`: `npm test | tail -40` then fails when `npm test` does, where it
 * would report `tail`'s success. The receipt line reads that status
 * (`server/receipt.ts`), and so does the model.
 */
import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { PIPEFAIL_DETAIL, isCheckCommand } from "../shared/checks.ts";
import { LOGINS_MARKER, NEEDS_LOGIN_HINT, looksLikeNeedsLogin, withoutSecrets, wrapForSandbox } from "./sandbox.ts";

/** How one allowed `bash` call is to be run. */
export interface BashPlan {
  /** The sandbox profile to run under (without the user's logins), or `null` to run as Pi normally does. */
  profile: string | null;
}

const GUIDELINE = `Under Pi Desk, bash may run a command without the user's logins: it can use the internet, but it cannot read their keys, tokens or keychain, so it can fetch and cannot publish (git push, npm publish, gh, a private repository). Only when a command fails because it needed a login, run it again with ${LOGINS_MARKER} in front of it; the user is then asked whether to allow it. Never add ${LOGINS_MARKER} to a command that has not failed that way.`;

const NOT_SEEN = "Pi Desk's permission gate did not see this call, so it was not run.";

/** `command`, with a failure anywhere in a pipe reported. A shell that does not know the option runs it as it is. */
export function withPipefail(command: string): string {
  return `(set -o pipefail) 2>/dev/null && set -o pipefail\n${command}`;
}

export function registerBash(pi: Pick<ExtensionAPI, "registerTool" | "on">): { plan: (toolCallId: string, plan: BashPlan) => void } {
  const plans = new Map<string, BashPlan>();
  /** Calls running without the user's logins, until their result is in. */
  const without = new Set<string>();
  const base = createBashToolDefinition(process.cwd());

  pi.registerTool({
    ...base,
    promptGuidelines: [...(base.promptGuidelines ?? []), GUIDELINE],
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const plan = plans.get(toolCallId);
      plans.delete(toolCallId);
      if (!plan) throw new Error(NOT_SEEN);
      const profile = plan.profile;
      const check = isCheckCommand(params.command);
      const started = (command: string) => (check ? withPipefail(command) : command);
      const marked = async (result: ReturnType<typeof base.execute>): ReturnType<typeof base.execute> => {
        const done = await result;
        return check ? { ...done, details: { ...done.details, [PIPEFAIL_DETAIL]: true } as typeof done.details } : done;
      };
      if (profile === null) return marked(createBashToolDefinition(ctx.cwd, { spawnHook: (spawn) => ({ ...spawn, command: started(spawn.command) }) }).execute(toolCallId, params, signal, onUpdate, ctx));
      without.add(toolCallId);
      // Without the user's logins: the sandbox keeps the stored ones out of reach, and the ones in the environment are left out (see `withoutSecrets`).
      const sandboxed = createBashToolDefinition(ctx.cwd, { spawnHook: (spawn) => ({ ...spawn, command: wrapForSandbox(started(spawn.command), profile), env: withoutSecrets(spawn.env) }) });
      return marked(sandboxed.execute(toolCallId, params, signal, onUpdate, ctx));
    },
  });

  pi.on("tool_result", (event) => {
    if (!without.delete(event.toolCallId)) return undefined;
    const text = event.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
    if (!looksLikeNeedsLogin(text)) return undefined;
    return { content: [...event.content, { type: "text", text: NEEDS_LOGIN_HINT }], ...(event.structuredContent === undefined ? {} : { structuredContent: event.structuredContent }) };
  });

  return { plan: (toolCallId, plan) => void plans.set(toolCallId, plan) };
}
