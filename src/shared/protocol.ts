/**
 * The wire contract between our server and the browser (one WebSocket).
 *
 * Server → browser is a replicated log: one `snapshot` of the whole state,
 * then numbered `action`s to apply with the shared reducer. `seq` lets the
 * browser detect a gap (it asks for a fresh snapshot with `resync`).
 *
 * Browser → server is a small set of intents. Each carries a `reqId` and gets
 * exactly one `result` back, so the UI can show a failure next to its cause.
 */
import { parseIntentAction } from "./intent.ts";
import type { IntentAction } from "./intent.ts";
import { ARTIFACT_REQUESTS, MAX_THREAD_FOLDERS, MAX_TITLE_CHARS, isBranchName, isKbProject, isKbTopic } from "./hub.ts";
import type { ArtifactRequest, FolderAccess, HubState, MemoryChoice, NewThreadFolder } from "./hub.ts";
import { MAX_IMAGES_PER_PROMPT, isBlobId } from "./images.ts";
import { isPermissionChoice, isPermissionMode } from "./permission-wire.ts";
import type { PermissionChoice, PermissionMode, RuleScope } from "./permission-wire.ts";
import { parseOutcomeEdit } from "./outcomes.ts";
import type { OutcomeEdit } from "./outcomes.ts";
import { parseQuery } from "./queries.ts";
import type { Query } from "./queries.ts";
import type { AppAction, AppState } from "./state/app-state.ts";

export const PROTOCOL_VERSION = 12;

export type ServerMsg =
  | { kind: "snapshot"; protocol: number; seq: number; state: AppState }
  | { kind: "action"; seq: number; action: AppAction }
  /**
   * The workspaces and threads, whole, each time they change; and which thread
   * this page is showing. Sent before the snapshot of that thread. A server
   * started for one conversation only (the recording, `--ephemeral`) never sends it.
   */
  | { kind: "hub"; hub: HubState; current: string | null }
  /** A thread's outcome record changed (a run's receipt, an edit): a page showing it asks for it again. */
  | { kind: "outcome_changed"; threadId: string }
  | { kind: "result"; reqId: string; ok: true }
  | { kind: "result"; reqId: string; ok: false; error: string }
  /** The reply to one `query`. `data` has the type `Answers[query.type]` (see `queries.ts`). */
  | { kind: "answer"; reqId: string; ok: true; data: unknown }
  | { kind: "answer"; reqId: string; ok: false; error: string };

export type ClientMsg =
  /**
   * `images` are references to images already uploaded with `POST /upload`
   * (see `images.ts`). The text may be empty when there is at least one image.
   */
  | { kind: "prompt"; reqId: string; text: string; images?: string[] }
  | { kind: "abort"; reqId: string }
  /** Like `prompt`, but kept until Pi finishes what it is doing. Refused when the queue is full. */
  | { kind: "queue_prompt"; reqId: string; text: string; images?: string[] }
  /** Take one message out of the queue. */
  | { kind: "unqueue_prompt"; reqId: string; id: string }
  /** Send the next queued message now, after the queue stopped (Pi must be idle). */
  | { kind: "resume_queue"; reqId: string }
  | { kind: "restart_agent"; reqId: string }
  /** The user's answer to an open question from the permission gate. */
  | { kind: "permission"; reqId: string; requestId: string; choice: PermissionChoice }
  /** Choose how this project asks: every time, or only for what reaches the internet. `asDefault` sets what new projects start with instead. */
  | { kind: "set_permission_mode"; reqId: string; mode: PermissionMode; asDefault?: boolean }
  /** Forget one saved "always allow". */
  | { kind: "remove_permission_rule"; reqId: string; scope: RuleScope; rule: string }
  /** May Pi's reading tools leave the thread's folders (never into places that hold secrets)? One switch for every thread. */
  | { kind: "set_read_anywhere"; reqId: string; on: boolean }
  | { kind: "new_session"; reqId: string }
  /** `path` must be one of the session files Pi lists for this project. */
  | { kind: "switch_session"; reqId: string; path: string }
  | { kind: "set_model"; reqId: string; provider: string; modelId: string }
  | { kind: "set_thinking"; reqId: string; level: string }
  /** Ask the app to show its folder dialog and add what is chosen (the Mac app only; the page never names the path). */
  | { kind: "choose_folder"; reqId: string }
  /** Add a folder by path (the browser form only, where there is no dialog to ask). */
  | { kind: "add_folder"; reqId: string; path: string }
  | { kind: "remove_folder"; reqId: string; path: string }
  // ---- workspaces and threads (see `hub.ts`) ----
  /** Show another thread in this page. Its Pi is started if it is not running. */
  | { kind: "open_thread"; reqId: string; threadId: string }
  /** Make a thread and show it. An empty title means "name it after the first message". `memory` only when you chose where it goes. */
  | { kind: "create_thread"; reqId: string; workspaceId: string; title: string; folders: NewThreadFolder[]; memory?: MemoryChoice }
  /** Keep the memory of the thread shown somewhere else in the knowledge base from now on. Nothing is moved. */
  | { kind: "set_thread_memory"; reqId: string; memory: MemoryChoice }
  | { kind: "rename_thread"; reqId: string; threadId: string; title: string }
  /** Take a thread off the lists. Nothing of it is deleted. */
  | { kind: "archive_thread"; reqId: string; threadId: string }
  /** Put an archived thread back on the list. */
  | { kind: "unarchive_thread"; reqId: string; threadId: string }
  /** Forget a thread and delete its conversation (Pi's session file). Folders and saved artifacts stay. */
  | { kind: "delete_thread"; reqId: string; threadId: string }
  /** Make a thread that begins as a copy of this one's conversation, and show it. */
  | { kind: "branch_thread"; reqId: string; threadId: string }
  /** Something done in the intent panel of a thread: edit it, keep or undo Pi's change, answer Pi's question, split off a detour. */
  | { kind: "intent_action"; reqId: string; threadId: string; intent: IntentAction }
  /** Take a thread out of the review queue: you have seen what Pi did. */
  | { kind: "mark_reviewed"; reqId: string; threadId: string }
  /** Send a thread waiting for review to the back of the queue. */
  | { kind: "review_later"; reqId: string; threadId: string }
  /** May Pi change files in an added folder of the thread shown, or only read them? */
  | { kind: "set_folder_access"; reqId: string; path: string; access: FolderAccess }
  /** `folder` only in the browser form; in the app a workspace is made from the folder dialog (`choose_workspace_folder` without an id). */
  | { kind: "create_workspace"; reqId: string; name: string; folder?: string }
  | { kind: "rename_workspace"; reqId: string; workspaceId: string; name: string }
  /** Forget a workspace and its threads. Nothing on disk is deleted. */
  | { kind: "remove_workspace"; reqId: string; workspaceId: string }
  /** Ask the app for its folder dialog: the choice is added to the workspace, or, without an id, becomes a new workspace. */
  | { kind: "choose_workspace_folder"; reqId: string; workspaceId?: string }
  /** The browser form, which has no dialog. */
  | { kind: "add_workspace_folder"; reqId: string; workspaceId: string; path: string }
  | { kind: "remove_workspace_folder"; reqId: string; workspaceId: string; path: string }
  /** Save where the thread shown stands into its work folder in the knowledge base. */
  | { kind: "save_snapshot"; reqId: string; note: string }
  /** Ask Pi, in the thread shown, to make an artifact. */
  | { kind: "make_artifact"; reqId: string; artifact: ArtifactRequest }
  /** Speak the explainer of the thread shown. The result arrives when the sound is built. */
  | { kind: "build_narration"; reqId: string }
  /** The owner changes the outcome record of the thread shown (see `outcomes.ts`). */
  | { kind: "outcome_edit"; reqId: string; edit: OutcomeEdit }
  /** Ask Pi for the current workflow stage of the thread shown, and only that stage. */
  | { kind: "run_workflow_stage"; reqId: string }
  /** Ask Pi an evaluation case's prompt, word for word, in the thread shown. */
  | { kind: "run_eval_case"; reqId: string; caseId: string }
  /** Give Pi the project's approved lessons, in a message. */
  | { kind: "brief_lessons"; reqId: string }
  /** A question from the reader pane or the header. Answered with one `answer`, not a `result`. */
  | { kind: "query"; reqId: string; query: Query }
  | { kind: "resync" };

export const MAX_PROMPT_CHARS = 1_000_000;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const shortString = (v: unknown, max: number): string | null => (typeof v === "string" && v !== "" && v.length <= max ? v : null);

/** A workspace or thread id: what the server itself makes up, and nothing else. */
const idString = (v: unknown): string | null => (typeof v === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(v) ? v : null);

/** A place in the knowledge base, by name only: the page never names a path there. */
function memoryChoice(value: unknown): MemoryChoice | null {
  if (!isRecord(value) || !isKbProject(value["project"])) return null;
  if (value["topic"] === undefined) return { project: value["project"] };
  return isKbTopic(value["topic"]) ? { project: value["project"], topic: value["topic"] } : null;
}

/** Validate a message from the browser. Returns `null` for anything unexpected. */
export function parseClientMsg(raw: string): ClientMsg | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  if (value["kind"] === "resync") return { kind: "resync" };

  const reqId = value["reqId"];
  if (typeof reqId !== "string" || reqId.length === 0 || reqId.length > 100) return null;
  switch (value["kind"]) {
    case "unqueue_prompt": {
      const id = shortString(value["id"], 40);
      return id === null ? null : { kind: "unqueue_prompt", reqId, id };
    }
    case "resume_queue":
      return { kind: "resume_queue", reqId };
    case "prompt":
    case "queue_prompt": {
      const kind = value["kind"];
      const text = value["text"];
      if (typeof text !== "string" || text.length > MAX_PROMPT_CHARS) return null;
      const images = value["images"] ?? [];
      if (!Array.isArray(images) || images.length > MAX_IMAGES_PER_PROMPT || !images.every(isBlobId)) return null;
      if (new Set(images).size !== images.length) return null;
      if (text.trim() === "" && images.length === 0) return null;
      return images.length > 0 ? { kind, reqId, text, images } : { kind, reqId, text };
    }
    case "abort":
      return { kind: "abort", reqId };
    case "restart_agent":
      return { kind: "restart_agent", reqId };
    case "new_session":
      return { kind: "new_session", reqId };
    case "switch_session": {
      const path = shortString(value["path"], 4096);
      return path === null ? null : { kind: "switch_session", reqId, path };
    }
    case "set_model": {
      const provider = shortString(value["provider"], 200);
      const modelId = shortString(value["modelId"], 200);
      return provider === null || modelId === null ? null : { kind: "set_model", reqId, provider, modelId };
    }
    case "set_thinking": {
      const level = shortString(value["level"], 20);
      return level === null || !/^[a-z]+$/.test(level) ? null : { kind: "set_thinking", reqId, level };
    }
    case "choose_folder":
      return { kind: "choose_folder", reqId };
    case "add_folder":
    case "remove_folder": {
      const path = shortString(value["path"], 4096);
      return path === null ? null : { kind: value["kind"], reqId, path };
    }
    case "open_thread":
    case "archive_thread":
    case "unarchive_thread":
    case "delete_thread":
    case "branch_thread":
    case "mark_reviewed":
    case "review_later": {
      const threadId = idString(value["threadId"]);
      return threadId === null ? null : { kind: value["kind"], reqId, threadId };
    }
    case "intent_action": {
      const threadId = idString(value["threadId"]);
      const intent = parseIntentAction(value["intent"]);
      return threadId === null || intent === null ? null : { kind: "intent_action", reqId, threadId, intent };
    }
    case "rename_thread": {
      const threadId = idString(value["threadId"]);
      const title = shortString(value["title"], MAX_TITLE_CHARS);
      return threadId === null || title === null ? null : { kind: "rename_thread", reqId, threadId, title };
    }
    case "create_thread": {
      const workspaceId = idString(value["workspaceId"]);
      const title = value["title"];
      const list = value["folders"];
      if (workspaceId === null || typeof title !== "string" || title.length > MAX_TITLE_CHARS || !Array.isArray(list) || list.length > MAX_THREAD_FOLDERS) return null;
      const folders: NewThreadFolder[] = [];
      for (const entry of list) {
        if (!isRecord(entry)) return null;
        const path = shortString(entry["path"], 4096);
        const access = entry["access"];
        const branch = entry["branch"];
        if (path === null || !path.startsWith("/") || (access !== "read" && access !== "write")) return null;
        if (branch !== undefined && (typeof branch !== "string" || !isBranchName(branch))) return null;
        folders.push(branch === undefined ? { path, access } : { path, access, branch });
      }
      if (value["memory"] === undefined) return { kind: "create_thread", reqId, workspaceId, title, folders };
      const memory = memoryChoice(value["memory"]);
      return memory === null ? null : { kind: "create_thread", reqId, workspaceId, title, folders, memory };
    }
    case "set_thread_memory": {
      const memory = memoryChoice(value["memory"]);
      return memory === null ? null : { kind: "set_thread_memory", reqId, memory };
    }
    case "set_folder_access": {
      const path = shortString(value["path"], 4096);
      const access = value["access"];
      return path === null || (access !== "read" && access !== "write") ? null : { kind: "set_folder_access", reqId, path, access };
    }
    case "create_workspace": {
      const name = shortString(value["name"], MAX_TITLE_CHARS);
      if (name === null) return null;
      if (value["folder"] === undefined) return { kind: "create_workspace", reqId, name };
      const folder = shortString(value["folder"], 4096);
      return folder === null ? null : { kind: "create_workspace", reqId, name, folder };
    }
    case "rename_workspace": {
      const workspaceId = idString(value["workspaceId"]);
      const name = shortString(value["name"], MAX_TITLE_CHARS);
      return workspaceId === null || name === null ? null : { kind: "rename_workspace", reqId, workspaceId, name };
    }
    case "remove_workspace": {
      const workspaceId = idString(value["workspaceId"]);
      return workspaceId === null ? null : { kind: "remove_workspace", reqId, workspaceId };
    }
    case "choose_workspace_folder": {
      if (value["workspaceId"] === undefined) return { kind: "choose_workspace_folder", reqId };
      const workspaceId = idString(value["workspaceId"]);
      return workspaceId === null ? null : { kind: "choose_workspace_folder", reqId, workspaceId };
    }
    case "add_workspace_folder":
    case "remove_workspace_folder": {
      const workspaceId = idString(value["workspaceId"]);
      const path = shortString(value["path"], 4096);
      return workspaceId === null || path === null ? null : { kind: value["kind"], reqId, workspaceId, path };
    }
    case "save_snapshot": {
      const note = value["note"] ?? "";
      return typeof note !== "string" || note.length > 4000 ? null : { kind: "save_snapshot", reqId, note };
    }
    case "make_artifact": {
      const artifact = ARTIFACT_REQUESTS.find((kind) => kind === value["artifact"]);
      return artifact === undefined ? null : { kind: "make_artifact", reqId, artifact };
    }
    case "build_narration":
      return { kind: "build_narration", reqId };
    case "outcome_edit": {
      const edit = parseOutcomeEdit(value["edit"]);
      return edit === null ? null : { kind: "outcome_edit", reqId, edit };
    }
    case "run_workflow_stage":
    case "brief_lessons":
      return { kind: value["kind"], reqId };
    case "run_eval_case": {
      const caseId = idString(value["caseId"]);
      return caseId === null ? null : { kind: "run_eval_case", reqId, caseId };
    }
    case "query": {
      const query = parseQuery(value["query"]);
      return query ? { kind: "query", reqId, query } : null;
    }
    case "set_permission_mode": {
      const mode = value["mode"];
      if (!isPermissionMode(mode)) return null;
      return value["asDefault"] === true ? { kind: "set_permission_mode", reqId, mode, asDefault: true } : { kind: "set_permission_mode", reqId, mode };
    }
    case "set_read_anywhere":
      return typeof value["on"] === "boolean" ? { kind: "set_read_anywhere", reqId, on: value["on"] } : null;
    case "remove_permission_rule": {
      const scope = value["scope"];
      const rule = shortString(value["rule"], 4000);
      return (scope !== "project" && scope !== "all") || rule === null ? null : { kind: "remove_permission_rule", reqId, scope, rule };
    }
    case "permission": {
      const requestId = value["requestId"];
      const choice = value["choice"];
      if (typeof requestId !== "string" || requestId === "" || requestId.length > 200 || !isPermissionChoice(choice)) return null;
      return { kind: "permission", reqId, requestId, choice };
    }
    default:
      return null;
  }
}

/**
 * Validate the envelope of a message from our own server. The payload (state,
 * action) was produced by our own typed code, so only the envelope is checked.
 */
export function parseServerMsg(raw: string): ServerMsg | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  switch (value["kind"]) {
    case "snapshot":
      return typeof value["seq"] === "number" && isRecord(value["state"]) ? (value as unknown as ServerMsg) : null;
    case "action":
      return typeof value["seq"] === "number" && isRecord(value["action"]) ? (value as unknown as ServerMsg) : null;
    case "outcome_changed":
      return typeof value["threadId"] === "string" ? (value as unknown as ServerMsg) : null;
    case "hub":
      return isRecord(value["hub"]) && (value["current"] === null || typeof value["current"] === "string") ? (value as unknown as ServerMsg) : null;
    case "result":
    case "answer":
      return typeof value["reqId"] === "string" && typeof value["ok"] === "boolean" ? (value as unknown as ServerMsg) : null;
    default:
      return null;
  }
}
