/**
 * What Pi is told with a prompt, apart from what you typed: which folders are
 * added to the conversation, and where the thread's memory is.
 *
 * The server decides what to say and when (only when it changed, and again in
 * a session that was opened anew); see `AgentHost.prompt`. It writes that note
 * to a small file just before it sends the prompt. This part of the gate reads
 * it in Pi's `before_agent_start` hook and hands it to Pi as a context message
 * of its own, the documented way for an extension to add context to a run. So
 * the prompt text reaches Pi exactly as typed: `/skill:name` and `/template`
 * are expanded as usual, and the session file holds your words, not ours.
 *
 * Like the folder list (`folder-list.ts`), the note travels through a file
 * because an extension has no other way to hear from outside Pi. The file sits
 * beside the folder list, in the folder no file tool may touch.
 *
 * Each note carries an id and is handed over once. A note for another session,
 * an unreadable file or an empty note adds nothing.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CONTEXT_MESSAGE_TYPE } from "../shared/folders.ts";
import { FOLDERS_FILE_ENV } from "./folder-list.ts";

/** Where the note for the next prompt is kept, given the file of the folder list. */
export function contextFileFor(foldersFile: string): string {
  return `${foldersFile.replace(/\.json$/, "")}.context.json`;
}

export interface PromptContext {
  id: string;
  text: string;
}

/** Leave the note for the next prompt of `sessionId` ("" for none), in one step. */
export function writePromptContext(file: string, sessionId: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const next = `${file}.next`;
  writeFileSync(next, `${JSON.stringify({ sessionId, id: randomUUID(), text })}\n`, { mode: 0o600 });
  renameSync(next, file);
}

/** The note left for `sessionId`, or null. Never throws. */
export function readPromptContext(file: string | undefined, sessionId: string): PromptContext | null {
  if (file === undefined || file === "") return null;
  try {
    const data: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof data !== "object" || data === null) return null;
    const record = data as Record<string, unknown>;
    if (record["sessionId"] !== sessionId || typeof record["id"] !== "string" || typeof record["text"] !== "string") return null;
    return { id: record["id"], text: record["text"] };
  } catch {
    return null;
  }
}

/** The parts of Pi's hook this uses. Tests pass plain objects of this shape. */
export interface ContextHookEvent {
  messageType: "user" | "custom";
}
export interface ContextHookContext {
  sessionManager: { getSessionId(): string };
}
export type ContextHookResult = { message: { customType: string; content: string; display: boolean } } | undefined;

/** Build the hook. `file` is where the server leaves the note; the default derives it from the folder list's place. */
export function createContextHook(file: () => string | undefined = () => {
  const folders = process.env[FOLDERS_FILE_ENV];
  return folders === undefined || folders === "" ? undefined : contextFileFor(folders);
}): (event: ContextHookEvent, ctx: ContextHookContext) => ContextHookResult {
  const delivered = new Set<string>();
  return (event, ctx) => {
    // Only a run started by a prompt: a note belongs with what was typed.
    if (event.messageType !== "user") return undefined;
    try {
      const context = readPromptContext(file(), ctx.sessionManager.getSessionId());
      if (context === null || context.text === "" || delivered.has(context.id)) return undefined;
      delivered.add(context.id);
      return { message: { customType: CONTEXT_MESSAGE_TYPE, content: context.text, display: true } };
    } catch {
      // Context is a help to the model; failing to add it must never stop the run.
      return undefined;
    }
  };
}

export function registerPromptContext(pi: Pick<ExtensionAPI, "on">): void {
  const hook = createContextHook();
  pi.on("before_agent_start", (event, ctx) => hook(event, ctx));
}
