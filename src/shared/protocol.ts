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
import { MAX_IMAGES_PER_PROMPT, isBlobId } from "./images.ts";
import { isPermissionChoice } from "./permission-wire.ts";
import type { PermissionChoice } from "./permission-wire.ts";
import { parseQuery } from "./queries.ts";
import type { Query } from "./queries.ts";
import type { AppAction, AppState } from "./state/app-state.ts";

export const PROTOCOL_VERSION = 7;

export type ServerMsg =
  | { kind: "snapshot"; protocol: number; seq: number; state: AppState }
  | { kind: "action"; seq: number; action: AppAction }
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
  | { kind: "restart_agent"; reqId: string }
  /** The user's answer to an open question from the permission gate. */
  | { kind: "permission"; reqId: string; requestId: string; choice: PermissionChoice }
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
  /** A question from the reader pane or the header. Answered with one `answer`, not a `result`. */
  | { kind: "query"; reqId: string; query: Query }
  | { kind: "resync" };

export const MAX_PROMPT_CHARS = 1_000_000;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const shortString = (v: unknown, max: number): string | null => (typeof v === "string" && v !== "" && v.length <= max ? v : null);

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
    case "prompt": {
      const text = value["text"];
      if (typeof text !== "string" || text.length > MAX_PROMPT_CHARS) return null;
      const images = value["images"] ?? [];
      if (!Array.isArray(images) || images.length > MAX_IMAGES_PER_PROMPT || !images.every(isBlobId)) return null;
      if (new Set(images).size !== images.length) return null;
      if (text.trim() === "" && images.length === 0) return null;
      return images.length > 0 ? { kind: "prompt", reqId, text, images } : { kind: "prompt", reqId, text };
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
    case "query": {
      const query = parseQuery(value["query"]);
      return query ? { kind: "query", reqId, query } : null;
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
    case "result":
    case "answer":
      return typeof value["reqId"] === "string" && typeof value["ok"] === "boolean" ? (value as unknown as ServerMsg) : null;
    default:
      return null;
  }
}
