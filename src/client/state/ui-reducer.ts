/**
 * Browser-side state: a replica of the server's AppState plus the few things
 * only this tab knows (is the socket up, which requests are still in flight).
 *
 * Pure, like the shared reducer it wraps.
 */
import { PROTOCOL_VERSION } from "../../shared/protocol.ts";
import type { ClientMsg, ServerMsg } from "../../shared/protocol.ts";
import { appReducer } from "../../shared/state/app-reducer.ts";
import type { HubState } from "../../shared/hub.ts";
import { MAX_QUEUED } from "../../shared/state/app-state.ts";
import type { AppState } from "../../shared/state/app-state.ts";

/** Requests that change something and get a `result`. Reader questions (`query`) are answered separately. */
export type Intent = Exclude<ClientMsg["kind"], "resync" | "query">;

export interface UiState {
  conn: "connecting" | "open" | "closed";
  /** Replica of the server state. `null` until the first snapshot arrives. */
  app: AppState | null;
  /** The workspaces and threads. `null` when the server has none (it runs one conversation only), or has not said yet. */
  hub: HubState | null;
  /** The thread `app` is the conversation of. `null` when no thread is shown. */
  current: string | null;
  /** Sequence number of the last action applied to `app`. */
  seq: number;
  /** We missed or could not apply an action: `app` is stale until a new snapshot. */
  needsResync: boolean;
  /** Requests sent to the server that have no result yet, by request id. */
  inFlight: Record<string, Intent>;
  /** The most recent failure worth showing to the user. */
  error: string | null;
  /** Counts changes to the outcome record of the thread shown; the outcome panel reads it again when this moves. */
  outcomeRev: number;
}

export type UiAction =
  | { type: "conn"; status: UiState["conn"] }
  | { type: "server"; msg: ServerMsg }
  | { type: "sent"; reqId: string; intent: Intent }
  | { type: "send_failed"; error: string }
  | { type: "dismiss_error" };

/** What is shown when something is sent while the socket is down. */
export const NOT_CONNECTED = "Not connected to the server.";

export const initialUiState: UiState = {
  conn: "connecting",
  app: null,
  hub: null,
  current: null,
  seq: 0,
  needsResync: false,
  inFlight: {},
  error: null,
  outcomeRev: 0,
};

export function uiReducer(state: UiState, action: UiAction): UiState {
  switch (action.type) {
    case "conn":
      // Connected again: a banner that says we are not would no longer be true. Other errors stay until dismissed.
      if (action.status === "open") return { ...state, conn: "open", error: state.error === NOT_CONNECTED ? null : state.error };
      // Results for requests sent on a socket that closed will never arrive.
      return { ...state, conn: action.status, inFlight: {} };
    case "sent":
      return { ...state, error: null, inFlight: { ...state.inFlight, [action.reqId]: action.intent } };
    case "send_failed":
      return { ...state, error: action.error };
    case "dismiss_error":
      return state.error === null ? state : { ...state, error: null };
    case "server":
      return onServerMsg(state, action.msg);
  }
}

function onServerMsg(state: UiState, msg: ServerMsg): UiState {
  switch (msg.kind) {
    case "snapshot":
      if (msg.protocol !== PROTOCOL_VERSION) {
        return { ...state, error: "The server was updated. Reload this page." };
      }
      return { ...state, app: msg.state, seq: msg.seq, needsResync: false };

    case "action": {
      if (state.app === null || state.needsResync) return state; // waiting for a snapshot
      if (msg.seq <= state.seq) return state; // already applied
      if (msg.seq !== state.seq + 1) return { ...state, needsResync: true }; // gap
      try {
        return { ...state, app: appReducer(state.app, msg.action), seq: msg.seq };
      } catch {
        // The server applied this action and we could not: ask for its state.
        return { ...state, needsResync: true };
      }
    }

    case "hub":
      // Another thread is about to be shown: what is on screen belongs to the old one until its snapshot arrives.
      if (msg.current !== state.current) return { ...state, hub: msg.hub, current: msg.current, app: null, seq: 0, needsResync: false };
      return { ...state, hub: msg.hub };

    case "outcome_changed":
      return msg.threadId === state.current ? { ...state, outcomeRev: state.outcomeRev + 1 } : state;

    case "answer":
      return state; // a reply to the reader; `connection.ts` hands it to whoever asked

    case "result": {
      if (!(msg.reqId in state.inFlight)) return state;
      const { [msg.reqId]: _done, ...inFlight } = state.inFlight;
      return { ...state, inFlight, error: msg.ok ? state.error : msg.error };
    }
  }
}

// ---- selectors: questions the view asks about the state ---------------------

export function isPending(state: UiState, intent: Intent): boolean {
  return Object.values(state.inFlight).includes(intent);
}

/** True while the agent is doing something a Stop button could interrupt. */
export function isBusy(state: UiState): boolean {
  return (state.app !== null && state.app.run.phase !== "idle") || isPending(state, "prompt");
}

export function canPrompt(state: UiState): boolean {
  return state.conn === "open" && state.app?.agent.phase === "ready" && !isBusy(state);
}

/** May a message be put in the queue? While Pi works, and there is room. */
export function canQueue(state: UiState): boolean {
  return state.conn === "open" && state.app?.agent.phase === "ready" && isBusy(state) && state.app.queue.length < MAX_QUEUED;
}
