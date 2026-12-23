/**
 * AgentHost: the one place that knows both sides.
 *
 *   browser sockets  <-- ServerMsg --  AgentHost  -- commands -->  PiProcess
 *                                      (owns AppState)  <-- records --
 *
 * It keeps the authoritative AppState by folding every action through the
 * shared reducer, numbers each action, and fans it out to subscribers. It also
 * supervises the Pi process: start, crash detection, restart with resume.
 *
 * Java analogy: a small supervisor/actor. All state changes go through
 * `dispatch`, and Node's single thread gives us what `synchronized` would.
 */
import { BlobStore } from "./blob-store.ts";
import { MODEL_CHANGED_STATUS } from "../shared/model-fallback.ts";
import { INTENT_STATUS_KEY, decodeIntentCall } from "../shared/intent.ts";
import type { IntentCall } from "../shared/intent.ts";
import { decodeThreadToolRequest } from "../shared/thread-tool-wire.ts";
import type { ThreadToolRequest } from "../shared/thread-tool-wire.ts";
import { DECISION_STATUS_KEY, DEFAULT_CHOICES, GATE_READY, GATE_STATUS_KEY, JUDGE_STATUS_KEY, decodeAsk, decodeDecision, decodeJudge } from "../shared/permission-wire.ts";
import type { PermissionChoice, PermissionMode } from "../shared/permission-wire.ts";
import type { PiRecord, RpcExtensionUIRequest, RpcSessionState } from "../shared/pi-records.ts";
import { PROTOCOL_VERSION } from "../shared/protocol.ts";
import type { ServerMsg } from "../shared/protocol.ts";
import { appReducer } from "../shared/state/app-reducer.ts";
import { FOLDERS_FILE_ENV, MAX_FOLDERS, checkFolder, writeFolderList } from "../pi-extension/folder-list.ts";
import { PERMISSIONS_FILE_ENV, THREAD_ENV, changePermissionSettings, readPermissionSettings } from "../pi-extension/permission-settings.ts";
import type { PermissionSettings, SettingsChange } from "../pi-extension/permission-settings.ts";
import { sandboxAvailable } from "../pi-extension/sandbox.ts";
import { formatFolderNote, formatMemoryNote, parsePromptNotes } from "../shared/folders.ts";
import type { MemoryPaths } from "../shared/folders.ts";
import { contextFileFor, writePromptContext } from "../pi-extension/prompt-context.ts";
import { MAX_QUEUED, initialAppState } from "../shared/state/app-state.ts";
import type { ModelsAnswer, SessionSummary } from "../shared/queries.ts";
import type { AppAction, AppState, ModelPrices, QueuedMessage, SessionInfo, SessionUsage } from "../shared/state/app-state.ts";
import type { PiLaunch } from "./pi-launch.ts";
import { listStoredSessions } from "./session-list.ts";
import type { StoredSession } from "./session-list.ts";
import { OVERSIZED_RECORD, PiProcess } from "./transport/pi-process.ts";
import type { PiExitInfo, SpawnFn } from "./transport/pi-process.ts";

export interface AgentHostOptions {
  projectDir: string;
  /** Bounded project/thread operations, bound by the hub to this source thread. */
  threadTool?: (request: ThreadToolRequest) => Promise<unknown>;
  /** Builds the launch command; receives the session file to resume, if any. */
  launch: (resumeSessionFile: string | undefined) => PiLaunch;
  spawn?: SpawnFn;
  /** How long Pi may take to answer its first command after spawning. */
  startupTimeoutMs?: number;
  shutdownGraceMs?: number;
  /** The largest record read from Pi (see `PiProcessOptions.maxRecordChars`). Tests lower it. */
  maxRecordChars?: number;
  /** How long to wait for the permission gate to announce itself after Pi answers. */
  gateTimeoutMs?: number;
  /** Lists the sessions stored for a folder. Tests substitute a fake; the default asks Pi's SDK. */
  listSessions?: (cwd: string) => Promise<StoredSession[]>;
  /** Where image bytes are kept. A fresh store unless one is passed in (tests). */
  blobs?: BlobStore;
  /** The conversation has no project folder: `projectDir` is Pi Desk's own empty folder. */
  noFolder?: boolean;
  /** The page may ask for the app's folder dialog (and may then not name a path itself). */
  folderDialog?: boolean;
  /** The file through which the permission gate learns the added folders (see `folder-list.ts`). Without it, folders cannot be added. */
  foldersFile?: string;
  /**
   * Remembers each session's folders between runs. Without it they last as long as this process.
   * `readOnly`: of `folders`, any just added that the user allowed for reading only.
   */
  folderStore?: { load(sessionId: string): string[]; save(sessionId: string, folders: readonly string[], readOnly?: readonly string[]): void };
  /**
   * Which of these added folders may be read but not changed, asked each time the list is written for the gate.
   * Given the list (real paths) so that the answer can be "all but the ones I know to be writable". Default: none.
   */
  readOnlyFolders?: (folders: readonly string[]) => readonly string[];
  /**
   * Places inside the added folders that no tool may open all the same (a knowledge base project's `traces`),
   * asked each time the list is written for the gate. Default: none.
   */
  sealedFolders?: () => readonly string[];
  /** Told the new list whenever it changes (the reader lists the folders' files). */
  onFolders?: (folders: readonly string[]) => void;
  /**
   * Which of the added folders are the conversation's memory (see `formatMemoryNote`), asked before each prompt.
   * Pi is told when the answer changed since it was last told. Default: the conversation has none.
   */
  memory?: () => MemoryPaths;
  /**
   * Where the permission settings are kept (see `permission-settings.ts`). The gate reads the same file.
   * Without it every command is asked about, as if the mode were "ask".
   */
  permissionsFile?: string;
  /** The thread this host serves: its mode and "read-only internet" are its own. Absent: the project's settings are used. */
  threadKey?: string;
  /** Can commands be run without the user's logins on this machine? Default: whether macOS's sandbox is there. */
  canSandbox?: boolean;
  /** What Pi is told about the thread's intent, asked before each prompt (`formatIntentNote`). Default: nothing. */
  intentNote?: () => string;
  /** Pi called `set_intent` (see `intent-tool.ts`). */
  onIntent?: (call: IntentCall) => void;
}

/** How much of a session's first message is sent to the browser as a reminder of what it was about. */
const FIRST_MESSAGE_CHARS = 160;

export type Listener = (msg: ServerMsg) => void;

/** Thrown for requests the host refuses; the message is safe to show in the UI. */
export class HostError extends Error {
  override readonly name = "HostError";
}

export class AgentHost {
  private readonly options: AgentHostOptions;
  private readonly listeners = new Set<Listener>();
  private state: AppState;
  private seq = 0;
  private pi: PiProcess | null = null;
  /**
   * Resolves when every Pi this host has let go of is gone, null when none is on its way out. `this.pi` is
   * cleared the moment a Pi is told to stop, but the process takes a while to leave, and a new one must not be
   * started beside it: two on one session file would corrupt it.
   */
  private stopping: Promise<void> | null = null;
  /** `stop()` was called: this host starts nothing any more. */
  private stopped = false;
  /** The restart going on, so that Restart pressed twice is one restart. */
  private restarting: Promise<void> | null = null;
  /** Since it was started, Pi sent a record larger than is read (see `jsonl.ts`), which was dropped. */
  private oversized = false;
  /** Bumped per spawned process, so late callbacks from an old one are ignored. */
  private generation = 0;
  /** Has the current process's permission gate announced itself? */
  private gateSeen = false;
  /** The decision model the gate said "auto" mode would ask, as "provider/id". Null: none, or Pi has not said yet. */
  private judge: string | null = null;
  private gateWaiters: Array<() => void> = [];
  /** The list of folders as Pi was last told it (JSON), "" if never. */
  private foldersTold = "";
  /** The memory as Pi was last told it (JSON), "" if never. */
  private memoryTold = "";
  /** The session the current list belongs to. */
  private foldersSession: string | null = null;
  /** For the ids of queued messages. */
  private nextQueued = 1;
  /** Ids of the queued messages Pi was given with "Send now" and has not taken in, oldest first. */
  private withPi: string[] = [];
  /** How many given messages Pi last said it holds. */
  private piHolds = 0;
  private takingBack = false;
  /** A prompt is on its way to Pi and its run has not started yet: Pi is not idle, whatever `run` says. */
  private awaitingRun = false;

  /** Image bytes, kept out of the state. The web server serves them and takes uploads into it. */
  readonly blobs: BlobStore;

  constructor(options: AgentHostOptions) {
    this.options = options;
    this.blobs = options.blobs ?? new BlobStore();
    this.state = initialAppState({
      cwd: options.projectDir,
      ...(options.noFolder ? { noFolder: true } : {}),
      ...(options.folderDialog ? { folderDialog: true } : {}),
    });
    this.state = { ...this.state, permissionSetup: this.permissionSetup(readPermissionSettings(options.permissionsFile, options.projectDir, options.threadKey)) };
  }

  // ---- subscriptions ------------------------------------------------------

  /**
   * Register a listener and return the snapshot it must apply first. Both
   * happen in the same synchronous step, so no action can fall in between.
   */
  subscribe(listener: Listener): { snapshot: ServerMsg; unsubscribe: () => void } {
    this.listeners.add(listener);
    return { snapshot: this.snapshot(), unsubscribe: () => this.listeners.delete(listener) };
  }

  snapshot(): ServerMsg {
    return { kind: "snapshot", protocol: PROTOCOL_VERSION, seq: this.seq, state: this.state };
  }

  getState(): AppState {
    return this.state;
  }

  // ---- lifecycle ----------------------------------------------------------

  /** Spawn Pi and load the session. Resolves when the agent is ready or has failed. */
  async start(): Promise<void> {
    if (this.stopped || this.pi?.isRunning) return;
    if (this.state.agent.phase !== "starting") this.dispatch({ type: "agent_status", status: { phase: "starting" } });
    // Not beside a Pi that is still leaving (a restart, or one that hung at start-up and is being killed).
    while (this.stopping) await this.stopping;
    // While that was waited for, the host may have been stopped, or another call may have started Pi.
    if (this.stopped || this.pi?.isRunning) return;
    const generation = ++this.generation;
    this.oversized = false;

    let launch: PiLaunch;
    try {
      launch = this.options.launch(this.state.session?.sessionFile);
    } catch (err) {
      this.dispatch({
        type: "agent_status",
        status: { phase: "crashed", code: null, signal: null, detail: (err as Error).message, stderrTail: "" },
      });
      return;
    }

    const pi = new PiProcess(
      {
        command: launch.command,
        args: launch.args,
        // The gate inside Pi reads the added folders from this file.
        env: {
          ...launch.env,
          ...(this.options.foldersFile !== undefined ? { [FOLDERS_FILE_ENV]: this.options.foldersFile } : {}),
          // ... and the thread's permission settings from this one.
          ...(this.options.permissionsFile !== undefined ? { [PERMISSIONS_FILE_ENV]: this.options.permissionsFile } : {}),
          ...(this.options.threadKey !== undefined ? { [THREAD_ENV]: this.options.threadKey } : {}),
        },
        cwd: this.options.projectDir,
        ...(this.options.spawn ? { spawn: this.options.spawn } : {}),
        ...(this.options.shutdownGraceMs !== undefined ? { shutdownGraceMs: this.options.shutdownGraceMs } : {}),
        ...(this.options.maxRecordChars !== undefined ? { maxRecordChars: this.options.maxRecordChars } : {}),
      },
      {
        onRecord: (record) => {
          if (generation === this.generation) this.onRecord(pi, record);
        },
        onExit: (info) => {
          if (generation === this.generation) this.onExit(info);
        },
      },
    );
    this.pi = pi;
    this.gateSeen = false;
    this.judge = null;
    pi.start();

    try {
      const timeoutMs = this.options.startupTimeoutMs ?? 30_000;
      const rpcState = await pi.request({ type: "get_state" }, { timeoutMs });
      const { messages } = await pi.request({ type: "get_messages" }, { timeoutMs });
      if (generation !== this.generation) return;
      // Do not take prompts from a Pi whose permission gate is not in place:
      // without it, Pi would run tools with nothing in front of them.
      if (!(await this.gateReady(this.options.gateTimeoutMs ?? 10_000))) {
        throw new Error("the permission gate did not load, so Pi was stopped rather than run without it");
      }
      if (generation !== this.generation) return;
      this.dispatch({ type: "history_loaded", messages: this.blobs.externalize(messages), isStreaming: rpcState.isStreaming });
      this.dispatch({ type: "agent_status", status: { phase: "ready" }, session: toSessionInfo(rpcState) });
      this.restoreFolders();
      void this.refreshUsage();
    } catch (err) {
      if (generation !== this.generation) return;
      // If the process died, onExit has already reported the crash. Otherwise
      // it is alive but not answering: report that and take it down.
      if (pi.isRunning) {
        this.generation++; // silence this process's callbacks from here on
        this.pi = null;
        // An answer that was too large to read never arrives, so start-up would time out. Say what happened instead.
        const why =
          this.oversized
            ? "Pi sent a record larger than Pi Desk reads in one piece, so its answer was lost. Most likely this conversation, with its images, has grown too large to load. Start a new thread."
            : (err as Error).message;
        this.dispatch({
          type: "agent_status",
          status: { phase: "crashed", code: null, signal: null, detail: `Pi did not start: ${why}`, stderrTail: "" },
        });
        this.letGo(pi); // still alive: nothing is started until it is gone
      }
    }
  }

  /**
   * Stop the current process (if any) and start a new one, resuming the same session. One at a time: asked
   * again while a restart is going on, this returns that restart.
   */
  restart(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.restarting) return this.restarting;
    const restarting = (async () => {
      const gone = this.stopProcess();
      // Shown at once: the old Pi may take a while to leave, and nothing can be asked of it meanwhile.
      this.dispatch({ type: "agent_status", status: { phase: "starting" } });
      await gone;
      await this.start();
    })().finally(() => {
      if (this.restarting === restarting) this.restarting = null;
    });
    this.restarting = restarting;
    return restarting;
  }

  /**
   * Shut down for good (server exit, or the thread is put to sleep). Resolves when every Pi this host started
   * is gone, also one that hung at start-up. Nothing is started after this, not even by a restart that was waiting.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    await this.stopProcess();
    this.dispatch({ type: "agent_status", status: { phase: "stopped" } });
  }

  /**
   * Would stopping Pi now lose something? True while a prompt is on its way to Pi, a run is going on, a question
   * waits for an answer, or messages wait in the queue (which is kept here, not on disk).
   */
  isBusy(): boolean {
    if (this.awaitingRun || this.state.queue.length > 0) return true;
    return this.state.agent.phase === "ready" && (this.state.run.phase !== "idle" || this.state.permissions.length > 0);
  }

  // ---- intents from the browser ---------------------------------------------

  /** `imageRefs` name images already in the blob store (uploaded by the page). */
  async prompt(text: string, imageRefs: readonly string[] = []): Promise<void> {
    const pi = this.readyPi();
    const images = this.imagesFor(imageRefs);
    // Pi cannot see the list of added folders. When it has changed since Pi was last told, it is told with this prompt.
    const folders = JSON.stringify(this.state.folders);
    const tell = folders !== this.foldersTold && !(this.state.folders.length === 0 && this.foldersTold === "");
    // Nor what those folders are for. The ones that are its memory are named, after the list.
    const memory = this.options.memory?.() ?? {};
    const memoryKey = memory.work === undefined && memory.notes === undefined ? "" : JSON.stringify([memory.work ?? null, memory.notes ?? null]);
    const tellMemory = memoryKey !== this.memoryTold; // also when it had one and has none now
    const memoryNote = tellMemory ? formatMemoryNote(memory, "", true) : "";
    const folderNote = tell ? formatFolderNote(this.state.folders, memoryNote) : memoryNote;
    // And what the thread is for, with every prompt: Pi keeps it current (`shared/intent.ts`).
    const intentNote = this.options.intentNote?.() ?? "";
    const note = [folderNote, intentNote].filter((part) => part !== "").join("\n\n");
    // The note is not put into what you typed: it is left for the gate, which hands it to Pi as a context
    // message when the run starts (`prompt-context.ts`). The prompt goes to Pi exactly as written. A note
    // is always written, "" when there is nothing to say, so no older one can be handed over by mistake.
    const contextFile = this.options.foldersFile === undefined ? undefined : contextFileFor(this.options.foldersFile);
    const sessionId = this.state.session?.sessionId;
    const canTell = contextFile !== undefined && sessionId !== undefined;
    if (canTell) writePromptContext(contextFile, sessionId, note);
    // Pi itself rejects a prompt sent while it is streaming; we do not second-guess it here.
    const before = this.awaitingRun;
    this.awaitingRun = true;
    let started = true;
    try {
      const answer: { disposition?: string } | undefined = await pi.request({ type: "prompt", message: text, ...(images.length > 0 ? { images } : {}) });
      // An extension took the prompt, or Pi kept it for later: no run of its own is coming.
      if (answer?.disposition !== undefined && answer.disposition !== "started") {
        this.awaitingRun = false;
        started = false;
      }
    } catch (err) {
      this.awaitingRun = before; // a refusal says nothing about a prompt sent earlier
      throw err;
    }
    // Told only when a run started, which is when the gate hands the note over.
    if (!canTell || !started) return;
    if (tell) this.foldersTold = folders;
    if (tellMemory) this.memoryTold = memoryKey;
  }

  /** Images as Pi takes them, from the blob store. */
  private imagesFor(imageRefs: readonly string[]) {
    return imageRefs.map((ref) => {
      const image = this.blobs.get(ref);
      if (!image) throw new HostError("An attached image is no longer available. Attach it again.");
      return { type: "image" as const, data: image.bytes.toString("base64"), mimeType: image.mimeType };
    });
  }

  // ---- the queue: messages written while Pi works -----------------------------
  //
  // Kept here and not in Pi's own follow-up queue, so that one message can be
  // taken out again, images go along, and each is sent as an ordinary prompt
  // (with the folder note it may need). The next one goes out when Pi finishes
  // a run on its own. After Stop, or a failure, the queue waits for the user.

  /**
   * What the page sends as a message. The page may be a moment behind: if Pi is
   * working after all, or a prompt is on its way to it, the message is queued
   * rather than refused by Pi.
   */
  async send(text: string, imageRefs: readonly string[] = []): Promise<void> {
    if (this.awaitingRun || this.state.run.phase !== "idle") return this.enqueue(text, imageRefs);
    await this.prompt(text, imageRefs);
  }

  /** Keep a message for later. If Pi is in fact idle (the page was a moment behind), it is sent at once. */
  enqueue(text: string, imageRefs: readonly string[] = []): void {
    this.readyPi();
    if (this.state.queue.length >= MAX_QUEUED) throw new HostError(`${MAX_QUEUED} messages are already waiting. Remove one, or wait until Pi has taken the next.`);
    const images = imageRefs.map((ref) => {
      const image = this.blobs.get(ref);
      if (!image) throw new HostError("An attached image is no longer available. Attach it again.");
      return { ref, mimeType: image.mimeType, bytes: image.bytes.length };
    });
    const queued: QueuedMessage = { id: `q${this.nextQueued++}`, text, ...(images.length > 0 ? { images } : {}) };
    this.setQueue([...this.state.queue, queued], this.state.queuePaused);
    if (!this.state.queuePaused) this.sendNextQueued();
  }

  unqueue(id: string): void {
    if (!this.state.queue.some((m) => m.id === id && !m.sent)) throw new HostError("That message is no longer waiting: Pi has taken it.");
    this.setQueue(
      this.state.queue.filter((m) => m.id !== id),
      this.state.queuePaused,
    );
  }

  /**
   * Give a waiting message to Pi in the middle of its run (Pi's "steer"). Pi takes it in when the step it is on
   * ends: the tools it has started finish first. Until then it stays in the list, marked, so it is never out of sight.
   */
  async sendQueuedNow(id: string): Promise<void> {
    const pi = this.readyPi();
    const message = this.state.queue.find((m) => m.id === id);
    if (!message || message.sent) throw new HostError("That message is no longer waiting: Pi has taken it.");
    if (!this.awaitingRun && this.state.run.phase === "idle") {
      // The run ended a moment ago: it is an ordinary prompt, ahead of the others.
      this.setQueue([message, ...this.state.queue.filter((m) => m.id !== id)], false);
      return this.sendNextQueued();
    }
    const images = this.imagesFor(message.images?.map((image) => image.ref) ?? []);
    this.markSent(id, true);
    try {
      const answer: { disposition?: string } | undefined = await pi.request({ type: "steer", message: message.text, ...(images.length > 0 ? { images } : {}) });
      if (answer?.disposition === "handled") return this.setQueue(this.state.queue.filter((m) => m.id !== id), this.state.queuePaused); // an extension took it
      this.withPi.push(id);
      this.dropTaken(this.piHolds);
      // The run ended while this was on its way: nothing would take it in any more.
      if (this.state.run.phase === "idle" && !this.awaitingRun) {
        await this.takeBack(pi);
        this.sendNextQueued(); // not while the queue is stopped
      }
    } catch (err) {
      this.markSent(id, false);
      throw err;
    }
  }

  private markSent(id: string, sent: boolean): void {
    this.setQueue(
      this.state.queue.map((m) => {
        if (m.id !== id) return m;
        const { sent: _, ...rest } = m;
        return sent ? { ...rest, sent: true as const } : rest;
      }),
      this.state.queuePaused,
    );
  }

  /** Pi holds `left` of the messages it was given and has taken the older ones into the conversation. */
  private dropTaken(left: number): void {
    const taken = new Set(this.withPi.splice(0, Math.max(0, this.withPi.length - left)));
    if (taken.size > 0) this.setQueue(this.state.queue.filter((m) => !taken.has(m.id)), this.state.queuePaused);
  }

  /** Get back what Pi was given and has not taken in: after Stop or a failure it would go along with a later prompt. */
  private async takeBack(pi: PiProcess): Promise<void> {
    if (this.withPi.length === 0) return;
    this.takingBack = true; // Pi reports its list as empty now, which is not "taken into the conversation"
    try {
      const { steering } = await pi.request({ type: "clear_queue" });
      this.dropTaken(steering.length);
    } finally {
      this.takingBack = false;
      this.piHolds = 0;
      for (const id of this.withPi.splice(0)) this.markSent(id, false);
    }
  }

  /** Go on after the queue stopped: send the next message now. */
  resumeQueue(): void {
    this.idlePi();
    this.setQueue(this.state.queue, false);
    this.sendNextQueued();
  }

  private setQueue(queue: QueuedMessage[], paused: boolean): void {
    paused = paused && queue.length > 0; // an empty queue is not waiting for anybody
    if (queue === this.state.queue && paused === this.state.queuePaused) return;
    this.dispatch({ type: "queue_changed", queue, paused });
  }

  /** Send the oldest queued message, if Pi is idle and nothing is on its way already. */
  private sendNextQueued(): void {
    const next = this.state.queue.find((m) => !m.sent);
    if (next === undefined || this.awaitingRun || this.state.queuePaused) return;
    if (!this.pi?.isRunning || this.state.agent.phase !== "ready" || this.state.run.phase !== "idle") return;
    this.setQueue(this.state.queue.filter((m) => m !== next), false);
    this.prompt(next.text, next.images?.map((image) => image.ref) ?? []).catch(
      (err: unknown) => {
        // Not sent: it goes back to the front, and the queue waits for the user.
        this.setQueue([next, ...this.state.queue].slice(0, MAX_QUEUED), true);
        this.dispatch({ type: "notice", level: "error", text: `A queued message could not be sent: ${err instanceof Error ? err.message : String(err)}` });
      },
    );
  }

  /** A run ended. Pi finished on its own: the next message goes. Stopped, or ended in an error: the queue waits. */
  private afterRun(aborted: boolean): void {
    if (this.state.queue.length === 0) return;
    // Pi settled with a message it was given still in its hands: that one waits here again, with the others.
    if (this.withPi.length > 0 && this.pi) return void this.takeBack(this.pi).catch(() => undefined).then(() => this.afterRun(aborted));
    const last = this.state.timeline.findLast((item) => item.kind === "assistant");
    const failed = last?.kind === "assistant" && last.status === "error";
    if (aborted || failed) return this.setQueue(this.state.queue, true);
    this.setQueue(this.state.queue, false); // a run that ended well sets a stopped queue going again
    this.sendNextQueued();
  }

  async abort(): Promise<void> {
    const pi = this.readyPi();
    // Abort first. Pi then dismisses an open permission question itself, and
    // the gate can tell "the run was stopped" from "the user said no" (it
    // reports only the latter). Sending "cancelled" first would reach the gate
    // before the abort did, and the card would claim you denied the call.
    // Pi answers `abort` only once the session is idle again.
    // Before that, what Pi was given with "Send now" and has not taken in: you stopped it, so it waits for you.
    const back = this.takeBack(pi).catch(() => undefined);
    const aborted = pi.request({ type: "abort" }, { timeoutMs: 60_000 });
    // Then withdraw the questions on our side as well, so nothing can be left
    // waiting if a dialog was opened without the abort signal attached.
    for (const open of this.state.permissions) {
      pi.sendUiResponse({ type: "extension_ui_response", id: open.requestId, cancelled: true });
      this.dispatch({ type: "permission_closed", requestId: open.requestId });
    }
    await Promise.all([aborted, back]);
  }

  // ---- sessions, models, usage ------------------------------------------------

  /** The sessions Pi has stored for this project, newest first. */
  async listSessions(): Promise<SessionSummary[]> {
    const stored = await (this.options.listSessions ?? listStoredSessions)(this.options.projectDir);
    const current = this.state.session?.sessionFile;
    return stored
      .slice()
      .sort((a, b) => b.modified.getTime() - a.modified.getTime())
      .map((s) => ({
        path: s.path,
        id: s.id,
        ...(s.name !== undefined ? { name: s.name } : {}),
        modified: s.modified.toISOString(),
        messageCount: s.messageCount,
        // Without what the server put in front of it: those notes are longer than what is kept, and would be all that is left.
        firstMessage: parsePromptNotes(s.firstMessage).message.replace(/\s+/g, " ").trim().slice(0, FIRST_MESSAGE_CHARS),
        current: s.path === current,
      }));
  }

  /** Continue an earlier session of this project. */
  async switchSession(path: string): Promise<void> {
    const pi = this.idlePi();
    // Only a session Pi lists for this project: the browser cannot make Pi open an arbitrary file.
    if (!(await this.listSessions()).some((s) => s.path === path)) throw new HostError("That session is not one of this project's sessions.");
    const { cancelled } = await pi.request({ type: "switch_session", sessionPath: path });
    if (cancelled) throw new HostError("Pi did not switch sessions.");
    await this.reload(pi);
  }

  async newSession(): Promise<void> {
    const pi = this.idlePi();
    const { cancelled } = await pi.request({ type: "new_session" });
    if (cancelled) throw new HostError("Pi did not start a new session.");
    await this.reload(pi);
  }

  async listModels(): Promise<ModelsAnswer> {
    const pi = this.readyPi();
    const [{ models }, { levels }] = await Promise.all([pi.request({ type: "get_available_models" }), pi.request({ type: "get_available_thinking_levels" })]);
    const current = this.state.session?.model;
    return {
      models: models.map((m) => ({ provider: m.provider, id: m.id, name: m.name, contextWindow: m.contextWindow, current: m.provider === current?.provider && m.id === current.id })),
      thinkingLevels: [...levels],
    };
  }

  async setModel(provider: string, modelId: string): Promise<void> {
    const pi = this.idlePi();
    await pi.request({ type: "set_model", provider, modelId });
    await this.refreshSession(pi);
  }

  async setThinkingLevel(level: string): Promise<void> {
    const pi = this.idlePi();
    const { levels } = await pi.request({ type: "get_available_thinking_levels" });
    const known = levels.find((l) => l === level);
    if (known === undefined) throw new HostError(`This model has no "${level}" thinking level.`);
    await pi.request({ type: "set_thinking_level", level: known });
    await this.refreshSession(pi);
  }

  /** Pass the user's answer to the permission gate, which is holding the tool call. */
  answerPermission(requestId: string, choice: PermissionChoice): void {
    const pi = this.readyPi();
    // With two tabs open, the first answer wins.
    const open = this.state.permissions.find((request) => request.requestId === requestId);
    if (!open) throw new HostError("That question is no longer open.");
    if (!(open.choices ?? DEFAULT_CHOICES).includes(choice)) throw new HostError("That is not one of the answers to this question.");
    if ((choice === "folder" || choice === "folder-read") && open.kind === "folder" && open.folder !== undefined) {
      // Added before the gate hears the answer: the gate checks the call again against the list it then reads.
      // If the folder cannot be added, the gate still gets the answer, finds the path outside, and refuses the call.
      try {
        this.addFolder(open.folder, choice === "folder-read");
      } catch (err) {
        this.notice("error", `${open.folder} could not be added to this conversation: ${(err as Error).message}`);
      }
    }
    pi.sendUiResponse({ type: "extension_ui_response", id: requestId, value: choice });
    this.dispatch({ type: "permission_closed", requestId });
  }

  // ---- internals ----------------------------------------------------------

  /** Show a line in the conversation that is not from Pi (for example why a folder could not be added). */
  notice(level: "info" | "warning" | "error", text: string): void {
    this.dispatch({ type: "notice", level, text });
  }

  // ---- when Pi asks, and whether commands run with the user's logins ------------

  /**
   * Choose when Pi asks before a command, in this thread. Allowed at any
   * time, also while Pi is working: the gate reads the settings before every
   * tool call, so the choice counts from Pi's next command.
   */
  setPermissionMode(mode: PermissionMode): void {
    if (mode === "auto" && this.judge === null) throw new HostError("Auto needs a decision model to ask, and Pi can reach none. Add a key for one (see the README), then restart the agent.");
    this.changePermissions({ type: "mode", mode });
  }

  /** "Read-only internet" for this thread: commands run without the user's logins. Counts from Pi's next command. */
  setReadOnlyInternet(on: boolean): void {
    if (on && !this.canSandbox()) throw new HostError("Read-only internet needs macOS's sandbox, which is not available here.");
    this.changePermissions({ type: "read_only", on });
  }

  /**
   * May Pi's reading tools leave the conversation's folders? One switch for
   * every project and thread. Like the mode, it counts from Pi's next step.
   */
  setReadAnywhere(on: boolean): void {
    this.changePermissions({ type: "read_anywhere", on });
  }

  /** The settings may have changed without this host's doing ("read anywhere" in another thread, the gate naming its decision model): show them as they are now. */
  refreshPermissions(): void {
    const setup = this.permissionSetup(readPermissionSettings(this.options.permissionsFile, this.options.projectDir, this.options.threadKey));
    if (JSON.stringify(setup) !== JSON.stringify(this.state.permissionSetup)) this.dispatch({ type: "permission_setup", setup });
  }

  private canSandbox(): boolean {
    return this.options.canSandbox ?? sandboxAvailable();
  }

  /** The one place the settings change: the file first, so the state never claims what the gate would not honour. */
  private changePermissions(change: SettingsChange): void {
    if (this.options.permissionsFile === undefined) throw new HostError("This server was started without a place to keep permission settings.");
    const settings = changePermissionSettings(this.options.permissionsFile, this.options.projectDir, change, this.options.threadKey);
    this.dispatch({ type: "permission_setup", setup: this.permissionSetup(settings) });
  }

  /** The settings as the gate will honour them here: what cannot be honoured is shown as what happens instead. */
  private permissionSetup(settings: PermissionSettings): AppState["permissionSetup"] {
    const readOnlyAvailable = this.options.permissionsFile !== undefined && this.canSandbox();
    const judge = this.judge;
    const honoured = (mode: PermissionMode): PermissionMode => (mode === "auto" && judge === null ? "ask" : mode);
    return {
      mode: honoured(settings.mode),
      readOnly: readOnlyAvailable && settings.readOnly,
      readOnlyAvailable,
      ...(judge === null ? {} : { judge }),
      ...(settings.readAnywhere ? { readAnywhere: true } : {}),
    };
  }

  // ---- folders added to the conversation -------------------------------------

  /**
   * Let Pi work in one more folder, from now on, in this session. Allowed at
   * any time, also while Pi is working: the gate reads the list before every
   * tool call. `path` must already have been chosen by the user (the app's
   * dialog, or typed in the browser form); it is checked again here.
   */
  addFolder(path: string, readOnly = false): void {
    const sessionId = this.sessionIdForFolders();
    // Only a thread keeps which of its folders are read-only. Without one, a folder asked for reading only is not added at all.
    if (readOnly && (this.options.folderStore === undefined || this.options.readOnlyFolders === undefined)) throw new HostError("Folders cannot be added for reading only here.");
    const checked = checkFolder(path);
    if (!checked.ok) throw new HostError(checked.problem);
    const cwd = checkFolder(this.options.projectDir);
    if (!this.options.noFolder && cwd.ok && (checked.real === cwd.real || checked.real.startsWith(`${cwd.real}/`))) {
      throw new HostError("That folder is inside the project folder, which Pi can already work in.");
    }
    if (this.state.folders.includes(checked.real)) return;
    if (this.state.folders.length >= MAX_FOLDERS) throw new HostError(`A conversation can have at most ${MAX_FOLDERS} added folders.`);
    this.setFolders(sessionId, [...this.state.folders, checked.real], readOnly ? [checked.real] : []);
  }

  removeFolder(path: string): void {
    const sessionId = this.sessionIdForFolders();
    if (!this.state.folders.includes(path)) return;
    this.setFolders(sessionId, this.state.folders.filter((folder) => folder !== path));
  }

  private sessionIdForFolders(): string {
    const sessionId = this.state.session?.sessionId;
    if (this.options.foldersFile === undefined) throw new HostError("This server was started without support for added folders.");
    if (this.state.agent.phase !== "ready" || sessionId === undefined) throw new HostError("The agent is not running.");
    return sessionId;
  }

  /** The one place the list changes: the gate's file first, so the state never claims a folder the gate would refuse. */
  private setFolders(sessionId: string, folders: string[], readOnly: readonly string[] = []): void {
    // The store first: who decides what is read-only (a thread) must know the folder before the gate's file is written.
    this.options.folderStore?.save(sessionId, folders, readOnly);
    if (this.options.foldersFile !== undefined) this.writeGateList(this.options.foldersFile, sessionId, folders);
    this.dispatch({ type: "folders_changed", folders });
    this.options.onFolders?.(folders);
  }

  /** A session was opened (start, restart, new, switch): bring back its folders, dropping any that are gone. */
  private restoreFolders(sameSession = false): void {
    const sessionId = this.state.session?.sessionId;
    if (sessionId === undefined || this.options.foldersFile === undefined) return;
    const folders = (this.options.folderStore?.load(sessionId) ?? (sessionId === this.foldersSession ? this.state.folders : [])).flatMap((folder) => {
      const checked = checkFolder(folder);
      return checked.ok ? [checked.real] : [];
    });
    this.foldersSession = sessionId;
    // A freshly opened session is told again with its next prompt. A session that is only having its list
    // brought up to date is told what changed, and nothing when nothing did.
    if (!sameSession) {
      this.foldersTold = "";
      this.memoryTold = "";
    }
    this.writeGateList(this.options.foldersFile, sessionId, folders);
    if (JSON.stringify(folders) !== JSON.stringify(this.state.folders)) this.dispatch({ type: "folders_changed", folders });
    this.options.onFolders?.(folders);
  }

  /**
   * The folders this session should have were changed from outside (a thread's
   * folders, or which of them are read-only): read them again from the store
   * and tell the gate. Pi hears of it with its next prompt. Does nothing until
   * a session is open; opening one reads the store anyway.
   */
  reloadFolders(): void {
    if (this.state.agent.phase === "ready") this.restoreFolders(true);
  }

  private readOnlyAmong(folders: readonly string[]): string[] {
    const closed = this.options.readOnlyFolders?.(folders) ?? [];
    return folders.filter((folder) => closed.includes(folder));
  }

  /**
   * The list as the gate reads it: the folders, which of them are read-only, and the places inside them that stay
   * closed. `writeFolderList` is the gate's own (`folder-list.ts`).
   */
  private writeGateList(file: string, sessionId: string, folders: readonly string[]): void {
    writeFolderList(file, sessionId, folders, this.readOnlyAmong(folders), [...(this.options.sealedFolders?.() ?? [])]);
  }

  /** Pi, and only while it is doing nothing: sessions and models are not changed under a running turn. */
  private idlePi(): PiProcess {
    const pi = this.readyPi();
    if (this.state.run.phase !== "idle") throw new HostError("Pi is working. Stop it, or wait until it is done.");
    return pi;
  }

  /** The session in Pi changed (switched, or a new one): load its messages and everything shown about it. */
  private async reload(pi: PiProcess): Promise<void> {
    this.setQueue([], false); // what was waiting was meant for the conversation that is left
    const rpcState = await pi.request({ type: "get_state" });
    const { messages } = await pi.request({ type: "get_messages" });
    if (pi !== this.pi) return; // answered by a process that has since been replaced
    this.dispatch({ type: "history_loaded", messages: this.blobs.externalize(messages), isStreaming: rpcState.isStreaming });
    this.dispatch({ type: "agent_status", status: { phase: "ready" }, session: toSessionInfo(rpcState) });
    this.restoreFolders();
    await this.refreshUsage();
  }

  /** Model or thinking level changed: the conversation stays, the session line in the header changes. */
  private async refreshSession(pi: PiProcess): Promise<void> {
    const rpcState = await pi.request({ type: "get_state" });
    // An old Pi's late answer must not say "ready" for a process that is stopped, or still starting.
    if (pi !== this.pi || this.state.agent.phase !== "ready") return;
    this.dispatch({ type: "agent_status", status: { phase: "ready" }, session: toSessionInfo(rpcState) });
    await this.refreshUsage(); // the context window is the model's
  }

  /** Ask Pi for the token and context figures. Best effort: without them the header just shows none. */
  private async refreshUsage(): Promise<void> {
    const pi = this.pi;
    if (!pi?.isRunning) return;
    try {
      const stats = await pi.request({ type: "get_session_stats" });
      if (pi !== this.pi) return; // answered by a process that has since been replaced
      const usage: SessionUsage = {
        tokens: { ...stats.tokens },
        cost: stats.cost,
        ...(stats.contextUsage ? { context: { tokens: stats.contextUsage.tokens, window: stats.contextUsage.contextWindow, percent: stats.contextUsage.percent } } : {}),
      };
      this.dispatch({ type: "session_usage", usage });
    } catch {
      // Not worth an error on screen.
    }
  }

  private readyPi(): PiProcess {
    if (!this.pi?.isRunning || this.state.agent.phase !== "ready") throw new HostError("The agent is not running.");
    return this.pi;
  }

  /** Let go of the current process. Resolves when it, and any let go of earlier, is gone. */
  private stopProcess(): Promise<void> {
    const pi = this.pi;
    this.pi = null;
    this.awaitingRun = false;
    this.forgetGiven();
    this.setQueue(this.state.queue, true); // nothing is sent to a new process unasked
    this.generation++; // its exit is expected: do not report it as a crash
    if (pi?.isRunning) this.letGo(pi);
    return this.stopping ?? Promise.resolve();
  }

  /** Stop a process this host no longer speaks to, and remember that it is on its way out until it is gone. */
  private letGo(pi: PiProcess): void {
    const gone: Promise<void> = Promise.allSettled([this.stopping, pi.stop()]).then(() => {
      if (this.stopping === gone) this.stopping = null;
    });
    this.stopping = gone;
  }

  private onRecord(pi: PiProcess, record: PiRecord): void {
    switch (record.kind) {
      case "event":
        // Images in the event go to the blob store; the state and the page get references.
        this.dispatch({ type: "pi_event", event: this.blobs.externalize(record.event) });
        // After each model turn and at the end of a run, the figures have moved.
        if (record.event.type === "turn_end" || record.event.type === "agent_settled") void this.refreshUsage();
        if (record.event.type === "agent_start" || record.event.type === "agent_settled") this.awaitingRun = false;
        if (record.event.type === "queue_update" && !this.takingBack) {
          this.piHolds = record.event.steering.length;
          this.dropTaken(this.piHolds);
        }
        if (record.event.type === "agent_settled") this.afterRun(record.event.aborted);
        return;
      case "unknown":
        this.dispatch({ type: "pi_unknown", eventType: record.type });
        return;
      case "malformed":
        if (record.reason.startsWith(OVERSIZED_RECORD)) this.oversized = true;
        this.dispatch({ type: "pi_malformed", reason: record.reason, sample: record.sample });
        return;
      case "response":
        // A response nobody was waiting for: it arrived after its timeout, or
        // Pi could not parse something we sent (`command: "parse"`).
        this.dispatch({
          type: "pi_malformed",
          reason: `unmatched response to "${record.response.command}"${record.response.success ? "" : `: ${record.response.error}`}`,
          sample: "",
        });
        return;
      case "ui_request":
        this.onUiRequest(pi, record.request);
        return;
    }
  }

  /**
   * Requests from extensions. Pi is started with no extension but our
   * permission gate, so in practice these are the gate's three messages.
   */
  private onUiRequest(pi: PiProcess, request: RpcExtensionUIRequest): void {
    switch (request.method) {
      case "notify":
        this.dispatch({ type: "notice", level: request.notifyType ?? "info", text: request.message });
        return;
      case "setStatus": {
        if (request.statusKey === GATE_STATUS_KEY && request.statusText === GATE_READY) {
          this.gateSeen = true;
          for (const wake of this.gateWaiters.splice(0)) wake();
        } else if (request.statusKey === MODEL_CHANGED_STATUS) {
          void this.refreshSession(pi).catch(() => { /* Best effort; next session refresh also updates the picker. */ });
        } else if (request.statusKey === INTENT_STATUS_KEY) {
          const call = decodeIntentCall(request.statusText);
          if (call) this.options.onIntent?.(call);
        } else if (request.statusKey === JUDGE_STATUS_KEY) {
          const judge = decodeJudge(request.statusText);
          if (judge !== undefined) {
            this.judge = judge;
            this.refreshPermissions();
          }
        } else if (request.statusKey === DECISION_STATUS_KEY) {
          const report = decodeDecision(request.statusText);
          if (report) this.dispatch({ type: "tool_permission", toolCallId: report.toolCallId, decision: report.decision });
        }
        return;
      }
      case "select": {
        let ask = decodeAsk(request.title);
        // "Reading only" is offered where a thread can keep it so. Elsewhere the answer could not be honoured.
        if (ask?.kind === "folder" && (this.options.folderStore === undefined || this.options.readOnlyFolders === undefined)) {
          ask = { ...ask, choices: (ask.choices ?? []).filter((choice) => choice !== "folder-read") };
        }
        if (ask) {
          this.dispatch({ type: "permission_requested", request: { requestId: request.id, ...ask } });
          return;
        }
        // Not a question we understand: answer "cancelled" so nothing waits forever.
        pi.sendUiResponse({ type: "extension_ui_response", id: request.id, cancelled: true });
        return;
      }
      case "input": {
        const operation = decodeThreadToolRequest(request.title);
        if (operation && this.options.threadTool) {
          const generation = this.generation;
          void Promise.resolve().then(() => this.options.threadTool!(operation)).then(
            (data) => ({ ok: true, data }),
            (error: unknown) => ({ ok: false, error: error instanceof Error ? error.message : "Thread operation failed." }),
          ).then((result) => {
            if (generation === this.generation && pi.isRunning) pi.sendUiResponse({ type: "extension_ui_response", id: request.id, value: JSON.stringify(result) });
          }).catch(() => undefined); // The source process may have exited while the destination started.
        } else pi.sendUiResponse({ type: "extension_ui_response", id: request.id, cancelled: true });
        return;
      }
      case "confirm":
      case "editor":
        pi.sendUiResponse({ type: "extension_ui_response", id: request.id, cancelled: true });
        return;
      default:
        return; // widgets, titles, editor text: nothing to show
    }
  }

  /** Resolves true once the gate has announced itself, false if it has not within `timeoutMs`. */
  private gateReady(timeoutMs: number): Promise<boolean> {
    if (this.gateSeen) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref();
      this.gateWaiters.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  private onExit(info: PiExitInfo): void {
    this.pi = null;
    this.awaitingRun = false;
    this.forgetGiven();
    this.setQueue(this.state.queue, true);
    const how = info.spawnError ?? (info.signal ? `killed by ${info.signal}` : `exited with code ${info.code}`);
    this.dispatch({
      type: "agent_status",
      status: { phase: "crashed", code: info.code, signal: info.signal, detail: `Pi ${how}`, stderrTail: info.stderrTail },
    });
  }

  /** This Pi is gone, and with it the messages it was given and had not taken in: they wait here again. */
  private forgetGiven(): void {
    this.withPi = [];
    this.piHolds = 0;
    for (const message of this.state.queue) if (message.sent) this.markSent(message.id, false);
  }

  /** The only place state changes. Reduce, number, broadcast. */
  private dispatch(action: AppAction): void {
    try {
      this.state = appReducer(this.state, action);
    } catch (err) {
      // A reducer bug must not take the server down or desynchronise clients:
      // keep the old state and do not broadcast the action.
      console.error("[agent-host] reducer rejected an action:", err);
      return;
    }
    this.seq++;
    const msg: ServerMsg = { kind: "action", seq: this.seq, action };
    for (const listener of this.listeners) {
      try {
        listener(msg);
      } catch (err) {
        console.error("[agent-host] listener threw:", err);
      }
    }
  }
}

/** The model's list prices, when Pi has them and they are more than nothing. */
function modelPrices(model: object): { prices?: ModelPrices } {
  const cost: unknown = "cost" in model ? model.cost : undefined;
  if (typeof cost !== "object" || cost === null) return {};
  const price = (key: string): number | null => {
    const value = (cost as Record<string, unknown>)[key];
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
  };
  const input = price("input");
  const cacheRead = price("cacheRead");
  const cacheWrite = price("cacheWrite");
  return input !== null && input > 0 && cacheRead !== null && cacheWrite !== null ? { prices: { input, cacheRead, cacheWrite } } : {};
}

function toSessionInfo(state: RpcSessionState): SessionInfo {
  return {
    sessionId: state.sessionId,
    thinkingLevel: state.thinkingLevel,
    ...(state.sessionFile !== undefined ? { sessionFile: state.sessionFile } : {}),
    ...(state.sessionName !== undefined ? { sessionName: state.sessionName } : {}),
    ...(state.model
      ? {
          model: {
            provider: state.model.provider,
            id: state.model.id,
            name: state.model.name,
            contextWindow: state.model.contextWindow,
            ...(Array.isArray(state.model.input) ? { imageInput: state.model.input.includes("image") } : {}),
            ...modelPrices(state.model),
          },
        }
      : {}),
  };
}
