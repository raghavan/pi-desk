/**
 * The application state and the actions that change it.
 *
 * This is the single source of truth for "what is on screen". It is plain data
 * (JSON-serializable, no classes, no functions) so that:
 *   - the server can keep an authoritative copy and send it as a snapshot to a
 *     browser that connects or reloads in the middle of a run;
 *   - the browser applies the very same actions with the very same reducer and
 *     is guaranteed to arrive at the very same state.
 *
 * That is event sourcing: state = fold(reducer, actions). Java analogy: an
 * aggregate with an `apply(Event)` method and no setters; a late joiner gets a
 * snapshot plus the tail of the log, like a consumer of a compacted Kafka topic.
 */
import type { ImageRef } from "../images.ts";
import type { GateDecision, PermissionChoice, PermissionKind, PermissionMode } from "../permission-wire.ts";
import type { PiEvent, PiMessage } from "../pi-records.ts";

// ---- agent process --------------------------------------------------------

export type AgentStatus =
  | { phase: "starting" }
  | { phase: "ready" }
  /** The Pi process died without being asked to. */
  | { phase: "crashed"; code: number | null; signal: string | null; detail: string; stderrTail: string }
  /** The Pi process was stopped on purpose. */
  | { phase: "stopped" };

export interface ModelRef {
  provider: string;
  id: string;
  name: string;
  contextWindow: number;
  /** Does the model take images? Absent when Pi does not say. */
  imageInput?: boolean;
  /** List prices in US dollars for a million tokens. Absent when Pi has none for the model (a subscription, a local model). */
  prices?: ModelPrices;
}

export interface ModelPrices {
  input: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ProjectInfo {
  /** Pi's working folder. */
  cwd: string;
  /** The conversation was started without a project: `cwd` is Pi Desk's own empty folder, and work happens in added folders. */
  noFolder?: boolean;
  /** "Add folder" opens the Mac's folder dialog (the app). Otherwise the page asks for a path (the browser form). */
  folderDialog?: boolean;
}

export interface SessionInfo {
  sessionId: string;
  sessionFile?: string;
  sessionName?: string;
  model?: ModelRef;
  thinkingLevel: string;
}

/** Token and context figures for the session, as Pi reports them. */
export interface SessionUsage {
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  /** US dollars, by the model's list prices. */
  cost: number;
  /** How full the model's context window is. Absent when Pi cannot tell; the numbers are null right after a compaction. */
  context?: { tokens: number | null; window: number; percent: number | null };
}

// ---- run lifecycle --------------------------------------------------------

export type RunState =
  /** Pi will not do anything until the next prompt. `lastAborted` describes the previous run. */
  | { phase: "idle"; lastAborted: boolean }
  | { phase: "running" }
  | { phase: "retrying"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
  | { phase: "compacting"; reason: string; resumeTo: "idle" | "running" };

// ---- tools ----------------------------------------------------------------

export type ToolStatus =
  | "running"
  | "done"
  /** The tool failed, or was blocked before it ran. `output` holds the reason. */
  | "error"
  /** The run ended (stop, crash, restart) before this tool reported a result. */
  | "interrupted";

/** Pi cut the output to its own limits; the complete output may be in a file. */
export interface ToolTruncation {
  totalLines: number;
  outputLines: number;
  fullOutputPath?: string;
}

/**
 * One execution of a tool, keyed by `toolCallId`.
 *
 * The model's *request* for a tool lives in the assistant message (a
 * `toolCall` block). The *execution* is reported by separate events that
 * arrive later, so it is stored separately and the two are joined by id when
 * drawing. Java analogy: two tables with a foreign key, not a nested object —
 * a progress update touches one row and never has to search the timeline.
 */
export interface ToolRun {
  toolCallId: string;
  name: string;
  /** Arguments as Pi executed them (after validation). */
  args?: unknown;
  status: ToolStatus;
  /** Text output: the latest snapshot while running, the final result after. */
  output: string;
  /** Characters this app dropped from the end of `output` to bound memory. */
  clippedChars: number;
  /** Non-text parts of the result (images), which are counted, not kept. */
  images: number;
  truncation?: ToolTruncation;
  /** Unified patch of the change, when the tool reports one (the `edit` tool does). */
  patch?: string;
  exitCode?: number;
  /** A command that ran with the shell's `pipefail`: its status covers every part of a pipe (`bash-tool.ts`). */
  pipefail?: true;
  durationMs?: number;
  /** On whose authority the call ran or was refused, when the permission gate had to decide. */
  permission?: GateDecision;
}

/**
 * A question from the permission gate that the user has not answered yet.
 * Pi is holding the tool call until it gets an answer.
 */
export interface PermissionRequest {
  /** Pi's id for the dialog; the answer must quote it. */
  requestId: string;
  toolCallId: string;
  toolName: string;
  kind: PermissionKind;
  /** Exactly what will run if allowed, as the gate checked it. */
  path?: string;
  command?: string;
  /** The commands of the step's other calls that this one question also covers (see `PermissionAsk.also`). */
  also?: string[];
  /** The answers offered. Absent: allow, deny. */
  choices?: PermissionChoice[];
  /** In "auto" mode: the decision model was asked and did not say the command fits what the user asked for. */
  unsure?: boolean;
  /** For a path outside the conversation's folders: the folder that allowing adds. `path` is then where Pi asked to go. */
  folder?: string;
}

/** How permissions are set up for this thread: when Pi asks before a command, and whether commands run without the user's logins. */
export interface PermissionSetup {
  /** When Pi asks before a command, as the gate will honour it: "auto" without a decision model is shown as "ask". */
  mode: PermissionMode;
  /** "Read-only internet": commands run without the user's logins. False where that cannot be honoured. */
  readOnly: boolean;
  /** Can "read-only internet" be switched on here? It needs macOS's sandbox and a place to keep the choice. */
  readOnlyAvailable: boolean;
  /** The decision model "auto" asks, as "provider/id". Absent: Pi can reach none, and "auto" cannot be chosen. */
  judge?: string;
  /** May Pi's reading tools leave the thread's folders? Absent: no. */
  readAnywhere?: boolean;
}

export const NO_PERMISSION_SETUP: PermissionSetup = { mode: "ask", readOnly: false, readOnlyAvailable: false };

// ---- timeline -------------------------------------------------------------

export type Block =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  /** `argsText` is the raw JSON as it streams; `args` is set once the call is complete. */
  | { type: "toolCall"; toolCallId: string; name: string; argsText: string; args?: unknown };

export type AssistantStatus =
  | "streaming"
  | "complete"
  /** The user stopped the run. */
  | "aborted"
  /** The provider reported an error; see `errorMessage`. */
  | "error"
  /** The stream was cut off (agent crashed or restarted) before the message ended. */
  | "interrupted";

export interface UserItem {
  kind: "user";
  id: string;
  /** Pi's message timestamp (Unix ms). Used to recognise the same message again. */
  ts?: number;
  text: string;
  /** Images sent with the message, by reference (see `images.ts`). */
  images?: ImageRef[];
  /** The note Pi was given with this prompt (added folders, the thread's memory), from Pi Desk's context message. */
  note?: string;
}

export interface AssistantItem {
  kind: "assistant";
  id: string;
  ts?: number;
  blocks: Block[];
  status: AssistantStatus;
  errorMessage?: string;
}

export interface NoticeItem {
  kind: "notice";
  id: string;
  level: "info" | "warning" | "error";
  text: string;
}

export type TimelineItem = UserItem | AssistantItem | NoticeItem;

/** How many messages may wait in one conversation while Pi works. */
export const MAX_QUEUED = 3;

/** A message written while Pi was working. It is sent, oldest first, when Pi finishes a run on its own. */
export interface QueuedMessage {
  id: string;
  text: string;
  images?: ImageRef[];
  /** "Send now" was chosen: Pi has it, and takes it in when the step it is on ends. */
  sent?: true;
}

// ---- root -----------------------------------------------------------------

export interface Diagnostics {
  /** Lines from Pi that failed validation. */
  malformed: number;
  /** Well-formed records of a type this app does not know yet. */
  unknown: number;
  last?: { reason: string; sample: string };
}

export interface AppState {
  project: ProjectInfo;
  /** Folders added to the conversation besides the project folder: real, absolute paths. */
  folders: string[];
  agent: AgentStatus;
  session: SessionInfo | null;
  /** `null` until Pi has been asked. */
  usage: SessionUsage | null;
  run: RunState;
  timeline: TimelineItem[];
  /** Tool executions by `toolCallId`. See `ToolRun`. */
  tools: Record<string, ToolRun>;
  /** Open questions from the permission gate, oldest first. */
  permissions: PermissionRequest[];
  permissionSetup: PermissionSetup;
  /** Messages waiting to be sent, oldest first; at most `MAX_QUEUED`. Kept by the server while it runs, not on disk. */
  queue: QueuedMessage[];
  /** The queue is not sent from until you say so: you stopped Pi, or a run or a send failed. */
  queuePaused: boolean;
  /** Id of the assistant item currently receiving deltas, if any. */
  streamingId: string | null;
  /** Counter for timeline ids. Part of the state so that ids are deterministic. */
  nextId: number;
  diagnostics: Diagnostics;
}

export type AppAction =
  | { type: "agent_status"; status: AgentStatus; session?: SessionInfo | null }
  /** Replace the timeline with a session's stored messages (startup, resume, restart). */
  | { type: "history_loaded"; messages: PiMessage[]; isStreaming: boolean }
  | { type: "pi_event"; event: PiEvent }
  | { type: "session_usage"; usage: SessionUsage | null }
  | { type: "pi_unknown"; eventType: string }
  | { type: "pi_malformed"; reason: string; sample: string }
  | { type: "permission_requested"; request: PermissionRequest }
  /** The question was answered or withdrawn. */
  | { type: "permission_closed"; requestId: string }
  /** The gate reports what it decided for one tool call. */
  | { type: "tool_permission"; toolCallId: string; decision: GateDecision }
  | { type: "notice"; level: NoticeItem["level"]; text: string }
  /** The whole list of added folders, after one was added or removed, or another session was opened. */
  | { type: "folders_changed"; folders: string[] }
  /** The thread's mode or "read-only internet" changed, or what can be offered did. */
  | { type: "permission_setup"; setup: PermissionSetup }
  /** The whole queue, after a message joined or left it, or it stopped or went on. */
  | { type: "queue_changed"; queue: QueuedMessage[]; paused: boolean };

export function initialAppState(project: ProjectInfo): AppState {
  return {
    project,
    folders: [],
    agent: { phase: "starting" },
    session: null,
    usage: null,
    run: { phase: "idle", lastAborted: false },
    timeline: [],
    tools: {},
    permissions: [],
    permissionSetup: NO_PERMISSION_SETUP,
    queue: [],
    queuePaused: false,
    streamingId: null,
    nextId: 1,
    diagnostics: { malformed: 0, unknown: 0 },
  };
}
