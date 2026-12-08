import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { encodeAsk } from "../shared/permission-wire.ts";
import { THREAD_REQUEST_PREFIX } from "../shared/thread-tool-wire.ts";
import type { ThreadToolRequest } from "../shared/thread-tool-wire.ts";

async function request(ctx: ExtensionToolContext, value: ThreadToolRequest, signal?: AbortSignal) {
  if (ctx.mode !== "rpc" || !ctx.hasUI) throw new Error("Thread tools require Pi Desk's thread host.");
  signal?.throwIfAborted();
  const answer = await ctx.ui.input(THREAD_REQUEST_PREFIX + JSON.stringify(value), undefined, { ...(signal ? { signal } : {}), timeout: 120000 });
  if (answer === undefined) throw new Error("No thread-host response. The operation may have completed; check the sidebar before retrying.");
  const result = JSON.parse(answer) as { ok: boolean; data?: unknown; error?: string };
  if (!result.ok) throw new Error(result.error ?? "Thread operation failed.");
  return { content: [{ type: "text" as const, text: JSON.stringify(result.data) }], details: result.data };
}

export function registerThreadTools(pi: Pick<ExtensionAPI, "registerTool">): void {
  pi.registerTool({
    name: "list_projects", label: "List projects",
    description: "List Pi Desk projects with IDs, names and registered folders (up to 100 projects). Does not read their files or grant access.",
    parameters: Type.Object({}),
    async execute(_id, _params, signal, _update, ctx) { return request(ctx, { action: "list" }, signal); },
  });
  pi.registerTool({
    name: "start_thread", label: "Start project thread", executionMode: "sequential",
    description: "Create a fresh Pi Desk thread in an existing project, optionally send an agent-authored handoff and switch views. Asks the user to confirm. Does not copy this conversation, added folders or permissions. Use list_projects to resolve the project first. For multi-folder projects, choose one registered folder explicitly.",
    promptGuidelines: ["Use start_thread only when the user asks to start or hand off to another project thread. Include only necessary context in its message; do not copy secrets or private results without authorization."],
    parameters: Type.Object({
      project: Type.String({ minLength: 1, maxLength: 200, description: "Project ID or exact unique name from list_projects." }),
      title: Type.String({ minLength: 1, maxLength: 160 }),
      folder: Type.Optional(Type.String({ maxLength: 4096, description: "Registered working folder; required if the project has multiple folders." })),
      message: Type.Optional(Type.String({ minLength: 1, maxLength: 16000, description: "Optional handoff to send immediately to the destination agent. No transcript is copied automatically." })),
      open: Type.Optional(Type.Boolean({ description: "Switch pages currently showing this source thread to the new thread. Default true." })),
    }),
    async execute(id, params, signal, _update, ctx) {
      if (ctx.mode !== "rpc" || !ctx.hasUI) throw new Error("Thread tools require Pi Desk.");
      signal?.throwIfAborted();
      const value: ThreadToolRequest = { action: "start", ...params, open: params.open ?? true };
      const command = `Create thread ${JSON.stringify(params.title)} in project ${JSON.stringify(params.project)}${params.folder ? `, working folder ${params.folder}` : ""}.\n${value.open ? "Switch to it." : "Keep this view."}\n${params.message ? `Send this agent-authored handoff (starts the destination agent):\n${params.message}` : "No message will be sent."}\nThe new thread uses only its destination folder and normal destination permissions.`;
      const answer = await ctx.ui.select(encodeAsk({ toolCallId: id, toolName: "start_thread", kind: "command", command, choices: ["once", "deny"] }), ["once", "deny"], signal ? { signal } : {});
      if (answer !== "once") throw new Error("Thread creation was not approved. Do not retry without asking the user.");
      return request(ctx, value, signal);
    },
  });
}
