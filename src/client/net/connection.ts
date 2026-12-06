/**
 * Browser transport: one WebSocket to our server, with automatic reconnect.
 * Everything it learns goes into the store as an action; it renders nothing.
 */
import { parseServerMsg } from "../../shared/protocol.ts";
import type { PermissionChoice, PermissionMode, RuleScope } from "../../shared/permission-wire.ts";
import type { ClientMsg } from "../../shared/protocol.ts";
import type { AnswerFor, Query } from "../../shared/queries.ts";
import type { Store } from "../state/store.ts";
import type { UiAction, UiState } from "../state/ui-reducer.ts";

/** `Omit` that keeps a union a union. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** A request as callers write it: this module adds the `reqId`. */
export type Outgoing = DistributiveOmit<Exclude<ClientMsg, { kind: "resync" | "query" }>, "reqId">;

/** How long the reader waits for an answer before giving up on it. */
const QUERY_TIMEOUT_MS = 20_000;

export interface Connection {
  /** `images` are references from `uploadImage`. */
  prompt(text: string, images?: readonly string[]): void;
  abort(): void;
  /** Keep a message until Pi has finished what it is doing. */
  queuePrompt(text: string, images?: readonly string[]): void;
  unqueuePrompt(id: string): void;
  resumeQueue(): void;
  restartAgent(): void;
  answerPermission(requestId: string, choice: PermissionChoice): void;
  newSession(): void;
  switchSession(path: string): void;
  setModel(provider: string, modelId: string): void;
  setThinking(level: string): void;
  /** Ask the app for its folder dialog; what is chosen there is added to the conversation. */
  chooseFolder(): void;
  /** Add a folder by path (the browser form, which has no folder dialog). */
  addFolder(path: string): void;
  removeFolder(path: string): void;
  /** Choose how this project asks; with `asDefault`, what new projects start with. */
  setPermissionMode(mode: PermissionMode, asDefault?: boolean): void;
  /** Forget one saved "always allow". */
  removePermissionRule(scope: RuleScope, rule: string): void;
  /**
   * Send any request (workspaces, threads, the knowledge base: see `protocol.ts`)
   * and learn how it went. Resolves on success; rejects with the server's
   * message, which is also shown in the banner like any other failure.
   */
  call(body: Outgoing): Promise<void>;
  /** Ask the server a question for the reader pane. Rejects with a message fit to show. */
  query<Q extends Query>(query: Q): Promise<AnswerFor<Q>>;
  close(): void;
}

const RECONNECT_MIN_MS = 500;
const RECONNECT_MAX_MS = 5_000;

export function connect(store: Store<UiState, UiAction>, url = defaultUrl()): Connection {
  let ws: WebSocket | null = null;
  let closedByUs = false;
  let retryMs = RECONNECT_MIN_MS;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let resyncRequested = false;
  let nextReq = 1;
  /** Questions waiting for their answer, by request id. */
  const asked = new Map<string, { resolve(data: unknown): void; reject(err: Error): void; timer: ReturnType<typeof setTimeout> }>();
  /** Requests whose caller wants to know the outcome, by request id. */
  const called = new Map<string, { resolve(): void; reject(err: Error): void }>();
  const settle = (reqId: string): { resolve(data: unknown): void; reject(err: Error): void } | undefined => {
    const waiting = asked.get(reqId);
    if (!waiting) return undefined;
    asked.delete(reqId);
    clearTimeout(waiting.timer);
    return waiting;
  };

  function open(): void {
    store.dispatch({ type: "conn", status: "connecting" });
    const socket = new WebSocket(url);
    ws = socket;

    socket.onopen = () => {
      retryMs = RECONNECT_MIN_MS;
      resyncRequested = false;
      store.dispatch({ type: "conn", status: "open" });
    };
    socket.onmessage = (event) => {
      const msg = typeof event.data === "string" ? parseServerMsg(event.data) : null;
      if (msg === null) return;
      if (msg.kind === "answer") {
        const waiting = settle(msg.reqId);
        if (msg.ok) waiting?.resolve(msg.data);
        else waiting?.reject(new Error(msg.error));
        return;
      }
      store.dispatch({ type: "server", msg });
      if (msg.kind === "result") {
        const waiting = called.get(msg.reqId);
        called.delete(msg.reqId);
        if (msg.ok) waiting?.resolve();
        else waiting?.reject(new Error(msg.error));
      }
      if (msg.kind === "snapshot") resyncRequested = false;
      // The reducer noticed a gap in the sequence: ask once for a fresh snapshot.
      if (store.getState().needsResync && !resyncRequested) {
        resyncRequested = true;
        socket.send(JSON.stringify({ kind: "resync" } satisfies ClientMsg));
      }
    };
    socket.onclose = () => {
      if (ws === socket) ws = null;
      // Answers to questions sent on this socket will never arrive.
      for (const reqId of [...asked.keys()]) settle(reqId)?.reject(new Error("The connection to the server was lost."));
      for (const [reqId, waiting] of [...called]) {
        called.delete(reqId);
        waiting.reject(new Error("The connection to the server was lost."));
      }
      store.dispatch({ type: "conn", status: "closed" });
      if (closedByUs) return;
      retryTimer = setTimeout(open, retryMs);
      retryMs = Math.min(retryMs * 2, RECONNECT_MAX_MS);
    };
  }

  function send(body: Outgoing): string | null {
    if (ws === null || ws.readyState !== WebSocket.OPEN) {
      store.dispatch({ type: "send_failed", error: "Not connected to the server." });
      return null;
    }
    const reqId = `c${nextReq++}`;
    const msg = { ...body, reqId } as ClientMsg;
    store.dispatch({ type: "sent", reqId, intent: body.kind });
    ws.send(JSON.stringify(msg));
    return reqId;
  }

  open();

  return {
    prompt: (text, images = []) => void send(images.length > 0 ? { kind: "prompt", text, images: [...images] } : { kind: "prompt", text }),
    abort: () => void send({ kind: "abort" }),
    queuePrompt: (text, images = []) => void send(images.length > 0 ? { kind: "queue_prompt", text, images: [...images] } : { kind: "queue_prompt", text }),
    unqueuePrompt: (id) => void send({ kind: "unqueue_prompt", id }),
    resumeQueue: () => void send({ kind: "resume_queue" }),
    restartAgent: () => void send({ kind: "restart_agent" }),
    answerPermission: (requestId, choice) => void send({ kind: "permission", requestId, choice }),
    newSession: () => void send({ kind: "new_session" }),
    switchSession: (path) => void send({ kind: "switch_session", path }),
    setModel: (provider, modelId) => void send({ kind: "set_model", provider, modelId }),
    setThinking: (level) => void send({ kind: "set_thinking", level }),
    chooseFolder: () => void send({ kind: "choose_folder" }),
    addFolder: (path) => void send({ kind: "add_folder", path }),
    removeFolder: (path) => void send({ kind: "remove_folder", path }),
    setPermissionMode: (mode, asDefault) => void send(asDefault ? { kind: "set_permission_mode", mode, asDefault: true } : { kind: "set_permission_mode", mode }),
    removePermissionRule: (scope, rule) => void send({ kind: "remove_permission_rule", scope, rule }),
    call: (body) =>
      new Promise<void>((resolve, reject) => {
        const reqId = send(body);
        if (reqId === null) reject(new Error("Not connected to the server."));
        else called.set(reqId, { resolve, reject });
      }),
    query<Q extends Query>(query: Q): Promise<AnswerFor<Q>> {
      return new Promise<AnswerFor<Q>>((resolve, reject) => {
        if (ws === null || ws.readyState !== WebSocket.OPEN) return reject(new Error("Not connected to the server."));
        const reqId = `q${nextReq++}`;
        const timer = setTimeout(() => settle(reqId)?.reject(new Error("The server did not answer in time.")), QUERY_TIMEOUT_MS);
        asked.set(reqId, { resolve: resolve as (data: unknown) => void, reject, timer });
        ws.send(JSON.stringify({ kind: "query", reqId, query } satisfies ClientMsg));
      });
    },
    close() {
      closedByUs = true;
      clearTimeout(retryTimer);
      ws?.close();
    },
  };
}

function defaultUrl(): string {
  return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`;
}
