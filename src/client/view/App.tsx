import { useCallback, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from "react";
import { ARTIFACT_REQUESTS, ARTIFACT_REQUEST_LABEL } from "../../shared/hub.ts";
import type { ArtifactInfo, ArtifactRequest, HubState, ThreadInfo } from "../../shared/hub.ts";
import type { ToolRun } from "../../shared/state/app-state.ts";
import type { ImageRef } from "../../shared/images.ts";
import { DEFAULT_CHOICES } from "../../shared/permission-wire.ts";
import { formatViewing } from "../../shared/viewing.ts";
import type { Connection } from "../net/connection.ts";
import type { Store } from "../state/store.ts";
import { initialReaderState, readerReducer } from "../state/reader-reducer.ts";
import type { ReaderTarget } from "../state/reader-reducer.ts";
import { canPrompt, isBusy, isPending } from "../state/ui-reducer.ts";
import { buildFileIndex } from "../view-model/linkify.ts";
import { numberedThreads } from "../view-model/hub.ts";
import { cardFile, parseOpenHash } from "../view-model/links.ts";
import type { UiAction, UiState } from "../state/ui-reducer.ts";
import { Banners } from "./Banners.tsx";
import { Composer } from "./Composer.tsx";
import { ArtifactDock } from "./ArtifactDock.tsx";
import { ArtifactView } from "./Artifacts.tsx";
import { Header } from "./Header.tsx";
import type { HubView } from "./Header.tsx";
import { Library } from "./Library.tsx";
import { NewThread } from "./NewThread.tsx";
import { Overview } from "./Overview.tsx";
import type { ProposalInfo } from "./ProposalDiff.tsx";
import { QuickOpen } from "./QuickOpen.tsx";
import { Reader } from "./Reader.tsx";
import { Sidebar } from "./Sidebar.tsx";
import { Switcher } from "./Switcher.tsx";
import { Timeline } from "./Timeline.tsx";

const NO_TOOLS: Record<string, ToolRun> = {};
const NO_PERMISSIONS: never[] = [];

/**
 * The key that goes with a shortcut's letter: ⌘ on a Mac, Ctrl elsewhere. On a Mac, Ctrl with a letter
 * edits text (Ctrl+K deletes to the end of the line, Ctrl+N goes down a line) and must be left alone.
 */
const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const commandKey = (event: KeyboardEvent): boolean => (IS_MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey);

/** Is a dialog (jump, new thread, save snapshot, an artifact, open by name) over the page? They all share one backdrop. */
const dialogOpen = (): boolean => document.querySelector(".quick-open") !== null;

/** What the conversation's window is given when the server has workspaces and threads. */
interface Chrome {
  hub: HubState;
  thread: ThreadInfo | null;
  view: HubView;
  onView: (view: HubView) => void;
  sidebarShown: boolean;
  onToggleSidebar: () => void;
  /** Changes when the overview and the knowledge base should be read again. */
  refreshKey: string;
  onOpenArtifact: (artifact: ArtifactInfo) => void;
  onOpenThread: (threadId: string) => void;
  onMake: (kind: ArtifactRequest) => void;
  onSnapshot: () => void;
}

export function App({ store, connection }: { store: Store<UiState, UiAction>; connection: Connection }) {
  const ui = useSyncExternalStore(store.subscribe, store.getState);
  // A server for one conversation only (the recording, a throwaway run) sends no list of threads: the window is as it always was.
  if (ui.hub === null) return <Workbench store={store} connection={connection} />;
  return <HubApp store={store} connection={connection} hub={ui.hub} current={ui.current} />;
}

/**
 * The window with workspaces: the sidebar, and beside it one thread's
 * conversation, its overview, or the knowledge base. Which thread is shown is
 * the server's to say (`ui.current`); everything else here is this window's
 * own view state.
 */
function HubApp({ store, connection, hub, current }: { store: Store<UiState, UiAction>; connection: Connection; hub: HubState; current: string | null }) {
  const [view, setView] = useState<HubView>("conversation");
  const [sidebarShown, setSidebarShown] = useState(() => window.innerWidth >= 900);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [switcher, setSwitcher] = useState(false);
  const [newThread, setNewThread] = useState<{ workspaceId: string | undefined } | null>(null);
  const [artifact, setArtifact] = useState<ArtifactInfo | null>(null);
  const [snapshot, setSnapshot] = useState(false);
  const [refresh, setRefresh] = useState(0);

  const thread = hub.threads.find((t) => t.id === current) ?? null;
  const openThread = useCallback(
    (threadId: string) => {
      setView("conversation");
      if (window.innerWidth <= 760) setSidebarShown(false); // there the sidebar lies over the conversation
      if (threadId !== current) void connection.call({ kind: "open_thread", threadId }).catch(() => undefined); // the reason is shown in the banner
    },
    [connection, current],
  );
  const make = useCallback(
    (kind: ArtifactRequest) => {
      setView("conversation"); // the request is a message in the thread: show it being answered
      void connection.call({ kind: "make_artifact", artifact: kind }).catch(() => undefined);
    },
    [connection],
  );

  // Keys that work anywhere: ⌘K jump, ⌘N new thread, ⌘B knowledge base, ⇧⌘S sidebar, ⌘1 to ⌘9 a thread.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // Esc closes whatever dialog is open, wherever the focus went (a click on a dialog's text takes it out of the
      // dialog's controls). It reaches here only when the dialog itself did not handle it.
      if (event.key === "Escape" && (switcher || newThread !== null || artifact !== null || snapshot)) {
        event.preventDefault();
        event.stopImmediatePropagation(); // and it does not go on to stop Pi's run
        setSwitcher(false);
        setNewThread(null);
        setArtifact(null);
        setSnapshot(false);
        return;
      }
      if (!commandKey(event) || event.altKey) return;
      const key = event.key.toLowerCase();
      // Under an open dialog the window's shortcuts rest: ⌘N must not reset a half-filled "new thread". ⌘K still closes its own box.
      if (dialogOpen() && !(switcher && !event.shiftKey && key === "k")) return;
      if (!event.shiftKey && key === "k") setSwitcher((open) => !open);
      else if (!event.shiftKey && key === "n") setNewThread({ workspaceId: thread?.workspaceId });
      else if (!event.shiftKey && key === "b") setView((now) => (now === "library" ? "conversation" : "library"));
      else if (event.shiftKey && key === "s") setSidebarShown((shown) => !shown);
      else if (!event.shiftKey && /^[1-9]$/.test(event.key)) {
        const target = numberedThreads(hub, expanded, current)[Number(event.key) - 1];
        if (!target) return;
        openThread(target.id);
      } else return;
      event.preventDefault();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [hub, expanded, current, thread, openThread, switcher, newThread, artifact, snapshot]);

  const chrome: Chrome = {
    hub,
    thread,
    view,
    onView: setView,
    sidebarShown,
    onToggleSidebar: () => setSidebarShown((shown) => !shown),
    refreshKey: String(refresh),
    onOpenArtifact: setArtifact,
    onOpenThread: openThread,
    onMake: make,
    onSnapshot: () => setSnapshot(true),
  };

  return (
    <div className="app app-hub">
      {sidebarShown && (
        <Sidebar
          hub={hub}
          current={current}
          connection={connection}
          expanded={expanded}
          onToggleExpanded={(id) =>
            setExpanded((now) => {
              const next = new Set(now);
              if (!next.delete(id)) next.add(id);
              return next;
            })
          }
          libraryOpen={view === "library"}
          onHide={() => setSidebarShown(false)}
          onOpenThread={openThread}
          onNewThread={(workspaceId) => setNewThread({ workspaceId: workspaceId ?? thread?.workspaceId })}
          onJump={() => setSwitcher(true)}
          onLibrary={() => setView(view === "library" ? "conversation" : "library")}
        />
      )}
      {/* A new thread is a new window onto another conversation: the reader, the draft and what was followed start again. */}
      <Workbench key={current ?? "none"} store={store} connection={connection} chrome={chrome} />
      {switcher && (
        <Switcher
          hub={hub}
          connection={connection}
          onClose={() => setSwitcher(false)}
          onPick={(item) => {
            if (item.kind === "thread") openThread(item.thread.id);
            else if (item.kind === "artifact") setArtifact(item.artifact);
            else if (item.kind === "workspace") setNewThread({ workspaceId: item.workspace.id });
            else if (item.action === "new-thread") setNewThread({ workspaceId: thread?.workspaceId });
            else setView(item.action);
          }}
        />
      )}
      {newThread && (
        <NewThread hub={hub} connection={connection} workspaceId={newThread.workspaceId} onClose={(created) => {
            setNewThread(null);
            if (created) setView("conversation"); // the new thread is shown: show its conversation, not the view that was open
          }}
        />
      )}
      {artifact && <ArtifactView artifact={artifact} connection={connection} onClose={() => setArtifact(null)} onOpenThread={openThread} />}
      {snapshot && thread && (
        <SnapshotDialog
          thread={thread}
          connection={connection}
          onClose={(saved) => {
            setSnapshot(false);
            if (saved) setRefresh((n) => n + 1);
          }}
        />
      )}
    </div>
  );
}

/** "Save snapshot": an optional note, then the server writes the file. */
function SnapshotDialog({ thread, connection, onClose }: { thread: ThreadInfo; connection: Connection; onClose: (saved: boolean) => void }) {
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const save = () => {
    if (saving) return;
    setSaving(true);
    connection.call({ kind: "save_snapshot", note }).then(
      () => onClose(true),
      (err: Error) => {
        setSaving(false);
        setError(err.message);
      },
    );
  };
  return (
    <div className="quick-open" role="dialog" aria-label="Save snapshot" onMouseDown={(event) => event.target === event.currentTarget && onClose(false)}>
      <form
        className="dialog dialog-small"
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.stopPropagation();
            onClose(false);
          } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            save();
          }
        }}
      >
        <div className="dialog-head">
          <h1>Save snapshot</h1>
        </div>
        <p className="dialog-help">
          Saves where "{thread.title}" stands to the knowledge base: its folders, branches and changed files, the context figures, its artifacts, and your note. The conversation is not copied.
        </p>
        <label className="field">
          <span>Note (optional)</span>
          <textarea autoFocus rows={3} maxLength={4000} value={note} placeholder="What works, what is next" onChange={(event) => setNote(event.target.value)} />
        </label>
        {error !== "" && (
          <p className="panel-note panel-error" role="alert">
            {error}
          </p>
        )}
        <div className="dialog-foot">
          <span className="spacer" />
          <button type="button" className="btn btn-quiet" onClick={() => onClose(false)}>
            Cancel
          </button>
          <button type="submit" className="btn btn-send" disabled={saving}>
            {saving ? "Saving…" : "Save ⌘↵"}
          </button>
        </div>
      </form>
    </div>
  );
}

function Workbench({ store, connection, chrome }: { store: Store<UiState, UiAction>; connection: Connection; chrome?: Chrome }) {
  const ui = useSyncExternalStore(store.subscribe, store.getState);
  const view = chrome?.view ?? "conversation";
  const app = ui.app;
  const busy = isBusy(ui);
  const stopping = isPending(ui, "abort");
  const cwd = app?.project.cwd ?? "";

  const stop = useCallback(() => {
    if (busy && !stopping) connection.abort();
  }, [busy, stopping, connection]);

  // The reader pane: view state of this window, so it lives here and not on the server.
  const [reader, readerDispatch] = useReducer(readerReducer, initialReaderState);
  const openFile = useCallback((target: ReaderTarget) => readerDispatch({ type: "open", target }), []);

  // The project's files: for "open by name" and for recognising file names in replies.
  const [files, setFiles] = useState<string[] | null>(null);
  const [quickOpen, setQuickOpen] = useState(false);
  const ready = ui.conn === "open" && app !== null;
  const refreshFiles = useCallback(() => {
    connection.query({ type: "files" }).then(setFiles, () => undefined); // without the list, names are just not links
  }, [connection]);
  useEffect(() => {
    if (ready) refreshFiles();
  }, [ready, refreshFiles]);
  // Listed again after each run: Pi may have created or removed files.
  const runPhase = app?.run.phase;
  useEffect(() => {
    if (ready && runPhase === "idle") refreshFiles();
  }, [ready, runPhase, refreshFiles]);
  // A folder was added or removed: its files join or leave the list.
  const folderList = app?.folders.join("\n") ?? "";
  useEffect(() => {
    if (ready) refreshFiles();
  }, [ready, folderList, refreshFiles]);
  const fileIndex = useMemo(() => (files ? buildFileIndex(files, cwd) : null), [files, cwd]);

  // What the reader is showing goes with the next prompt, unless switched off.
  const [dockToggle, setDockToggle] = useState(0);
  const [attached, setAttached] = useState(true);
  const [focusSignal, setFocusSignal] = useState(0);
  const viewing = reader.visible && reader.current !== null && reader.current.proposal === undefined ? reader.viewing : null;
  const send = useCallback(
    (text: string, images: ImageRef[]) =>
      connection.prompt(
        viewing && attached ? formatViewing(viewing, text) : text,
        images.map((image) => image.ref),
      ),
    [connection, viewing, attached],
  );
  const askPi = useCallback(() => {
    setAttached(true);
    setFocusSignal((n) => n + 1);
  }, []);

  // A change Pi asks permission for is shown as a diff straight away: you should see it before you answer.
  const permissions = app?.permissions ?? NO_PERMISSIONS;
  const shownProposals = useRef(new Set<string>());
  useEffect(() => {
    for (const request of permissions) {
      if (request.kind !== "change" || request.path === undefined || shownProposals.current.has(request.requestId)) continue;
      shownProposals.current.add(request.requestId);
      openFile({ path: request.path, proposal: request.toolCallId });
    }
  }, [permissions, openFile]);

  const proposalOf = useCallback(
    (toolCallId: string): ProposalInfo | null => {
      if (!app) return null;
      for (let i = app.timeline.length - 1; i >= 0; i--) {
        const item = app.timeline[i];
        if (item?.kind !== "assistant") continue;
        const block = item.blocks.find((b) => b.type === "toolCall" && b.toolCallId === toolCallId);
        if (!block || block.type !== "toolCall") continue;
        const run = Object.hasOwn(app.tools, toolCallId) ? app.tools[toolCallId] : undefined;
        const asking = app.permissions.some((p) => p.toolCallId === toolCallId);
        const phase = asking ? "asking" : run?.status === "done" ? "done" : run?.status === "running" ? "running" : run ? "failed" : "asking";
        return { toolName: run?.name || block.name, args: run?.args ?? block.args, phase, decision: run?.permission };
      }
      return null;
    },
    [app],
  );

  // "Follow Pi": show each file Pi reads or changes as it starts on it. Only
  // calls that begin after this was switched on, and only while the reader is open.
  const tools = app?.tools ?? NO_TOOLS;
  const followed = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!reader.follow) {
      followed.current = null;
      return;
    }
    const first = followed.current === null;
    const seen = (followed.current ??= new Set<string>());
    for (const run of Object.values(tools)) {
      if (seen.has(run.toolCallId)) continue;
      seen.add(run.toolCallId);
      if (first || !reader.visible || run.status !== "running") continue; // calls from before, or nothing to show them in
      const target = cardFile(run.name, run.args, cwd);
      if (target) openFile(target);
    }
  }, [tools, reader.follow, reader.visible, cwd, openFile]);

  // A place in the code can be named in the page address (`#open=src/a.ts:12`).
  // It is consumed once and removed, so a reload does not reopen it.
  useEffect(() => {
    const follow = () => {
      const target = parseOpenHash(window.location.hash);
      if (!target) return;
      history.replaceState(null, "", window.location.pathname + window.location.search);
      openFile(target);
    };
    follow();
    window.addEventListener("hashchange", follow);
    return () => window.removeEventListener("hashchange", follow);
  }, [openFile]);

  /** The permission question the keyboard answers: the oldest open one. */
  const question = permissions[0];

  // Keys that work anywhere in the window: Esc stops the run, ⌘\\ hides and shows
  // the reader, ⌘P opens a file by name.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const command = commandKey(event);
      // A dialog over the page has the keyboard. Above all, ⌘↵ in "save snapshot" or "new thread" must not
      // also answer a permission question underneath: that would let a tool call run that nobody looked at.
      if (dialogOpen()) return;
      if (event.key === "Escape" && busy) {
        event.preventDefault();
        stop();
      } else if (view !== "conversation") {
        // The question, the reader and the files belong to the conversation. On the overview or in the knowledge
        // base they are not on screen, and a key must not answer a question nobody can see.
        return;
      } else if (command && question && (event.key === "Enter" || event.key.toLowerCase() === "d")) {
        // Answer the open permission question: ⌘↵ allow once, ⌘D deny, and ⇧⌘↵ the lasting answer
        // the question offers (for the session, or always in this project). Where it offers none, ⇧⌘↵ does nothing.
        event.preventDefault();
        const offered = question.choices ?? DEFAULT_CHOICES;
        const lasting = offered.find((choice) => choice === "session" || choice === "project");
        const choice = event.key !== "Enter" ? "deny" : event.shiftKey ? lasting : "once";
        if (choice !== undefined) connection.answerPermission(question.requestId, choice);
      } else if (command && !event.shiftKey && event.key.toLowerCase() === "j" && chrome?.thread) {
        event.preventDefault();
        setDockToggle((n) => n + 1); // ⌘J: the artifacts panel
      } else if (command && event.key === "\\") {
        event.preventDefault();
        readerDispatch({ type: "toggle" });
      } else if (command && !event.shiftKey && event.key.toLowerCase() === "p") {
        event.preventDefault();
        refreshFiles();
        setQuickOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, stop, refreshFiles, question, connection, view, chrome?.thread]);

  // The overview and the knowledge base are read again when a run ends: Pi may have saved something.
  const refreshKey = `${chrome?.refreshKey ?? ""}:${runPhase === "idle" ? "idle" : "busy"}:${chrome?.thread?.folders.length ?? 0}`;
  const canAsk = canPrompt(ui);
  // The artifacts panel looks again whenever a tool finishes: Pi saves artifacts with its tools, in the middle of a run.
  const toolsDone = Object.values(tools).filter((run) => run.status === "done").length;

  return (
    <div className={chrome ? "main" : "app"}>
      <Header ui={ui} connection={connection} busy={busy} chrome={chrome} />
      <Banners ui={ui} onRestart={connection.restartAgent} onDismissError={() => store.dispatch({ type: "dismiss_error" })} />
      {chrome && view === "library" && <Library hub={chrome.hub} thread={chrome.thread} connection={connection} refreshKey={refreshKey} onOpenArtifact={chrome.onOpenArtifact} onOpenThread={chrome.onOpenThread} />}
      {chrome?.thread && view === "overview" && (
        <Overview hub={chrome.hub} thread={chrome.thread} connection={connection} refreshKey={refreshKey} canAsk={canAsk} onOpenArtifact={chrome.onOpenArtifact} onMake={chrome.onMake} onSnapshot={chrome.onSnapshot} />
      )}
      {chrome && chrome.thread === null && view !== "library" && (
        <div className="no-thread">
          <p>No thread is open.</p>
          <p className="panel-sub">Choose one in the sidebar, press ⌘K to find one, or ⌘N to start a new one.</p>
        </div>
      )}
      {/* The conversation stays in the page while another view is shown, so a half-typed prompt is still there on return. */}
      <div className="split" hidden={view !== "conversation" || (chrome !== undefined && chrome.thread === null)}>
        <div className="chat">
          <Timeline
            items={app?.timeline ?? []}
            noFolder={app?.project.noFolder === true}
            tools={tools}
            permissions={permissions}
            onPermission={connection.answerPermission}
            onOpenFile={openFile}
            fileIndex={fileIndex}
            cwd={cwd}
            run={app?.run ?? null}
            loaded={app !== null}
          />
          {chrome?.thread && (
            <div className="thread-actions column" role="group" aria-label="Save to the knowledge base">
              <button type="button" className="link-button" onClick={chrome.onSnapshot} title="Save where this thread stands to the knowledge base. The conversation is not copied.">
                Save snapshot
              </button>
              {ARTIFACT_REQUESTS.map((kind) => (
                <button key={kind} type="button" className="link-button" disabled={!canAsk} onClick={() => chrome.onMake(kind)} title={`Ask Pi to make this thread's ${ARTIFACT_REQUEST_LABEL[kind].toLowerCase()} and save it to the knowledge base`}>
                  {kind === "explainer" ? "Make explainer" : `+ ${ARTIFACT_REQUEST_LABEL[kind]}`}
                </button>
              ))}
            </div>
          )}
          <Composer canSend={canPrompt(ui)} busy={busy} stopping={stopping} onSend={send} onStop={stop} viewing={viewing} attached={attached} imageInput={ui.app?.session?.model?.imageInput} onToggleAttached={() => setAttached((on) => !on)} focusSignal={focusSignal} />
        </div>
        {reader.visible && reader.current && <Reader state={reader} dispatch={readerDispatch} ask={connection.query} proposalOf={proposalOf} onAskPi={askPi} cwd={cwd} />}
        {chrome?.thread && app !== null && <ArtifactDock thread={chrome.thread} connection={connection} signal={`${refreshKey}:${toolsDone}`} toggleSignal={dockToggle} onExpand={chrome.onOpenArtifact} />}
      </div>
      {quickOpen && <QuickOpen files={files} onPick={(path) => openFile({ path })} onClose={() => setQuickOpen(false)} />}
    </div>
  );
}
