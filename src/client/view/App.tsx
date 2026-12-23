import { useCallback, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from "react";
import { keepDraft } from "../view-model/attachments.ts";
import type { Draft, Drafts } from "../view-model/attachments.ts";
import { DEFAULT_THREAD_TITLE, MAX_THREAD_FOLDERS, NO_FOLDER_WORKSPACE, reviewQueue } from "../../shared/hub.ts";
import type { ArtifactInfo, HubState, NewThreadFolder, ThreadInfo } from "../../shared/hub.ts";
import type { ToolRun } from "../../shared/state/app-state.ts";
import type { ImageRef } from "../../shared/images.ts";
import { DEFAULT_CHOICES } from "../../shared/permission-wire.ts";
import { formatViewing } from "../../shared/viewing.ts";
import type { Connection } from "../net/connection.ts";
import type { Store } from "../state/store.ts";
import { initialReaderState, readerReducer } from "../state/reader-reducer.ts";
import type { ReaderTarget } from "../state/reader-reducer.ts";
import { canPrompt, canQueue, isBusy, isPending } from "../state/ui-reducer.ts";
import { mayAnswerQuestion, mayArchive, mayStopRun } from "../view-model/keys.ts";
import type { KeyFacts, KeyPlace } from "../view-model/keys.ts";
import { buildFileIndex } from "../view-model/linkify.ts";
import { nextSidebarThread, numberedThreads } from "../view-model/hub.ts";
import type { OpenedArtifacts } from "../view-model/hub.ts";
import type { ReadingPlace, ReadingPlaces } from "../view-model/reading-place.ts";
import { parseOpenHash } from "../view-model/links.ts";
import { frontPanel, panelOrder } from "../view-model/panels.ts";
import type { SidePanel } from "../view-model/panels.ts";
import type { UiAction, UiState } from "../state/ui-reducer.ts";
import { Banners } from "./Banners.tsx";
import { Composer } from "./Composer.tsx";
import { ArtifactDock } from "./ArtifactDock.tsx";
import { ArtifactView } from "./Artifacts.tsx";
import { ContextDock } from "./ContextDock.tsx";
import { ComposerSettings, Header } from "./Header.tsx";
import type { HubView } from "./Header.tsx";
import { Library } from "./Library.tsx";
import type { ProposalInfo } from "./ProposalDiff.tsx";
import { QuickOpen } from "./QuickOpen.tsx";
import { Reader } from "./Reader.tsx";
import { registerFileLinks } from "../view-model/file-links.ts";
import { ReceiptLine, useReceipt } from "./ReceiptLine.tsx";
import { GoalRow } from "./StoryCard.tsx";
import { Sidebar } from "./Sidebar.tsx";
import { Timeline } from "./Timeline.tsx";

const NO_TOOLS: Record<string, ToolRun> = {};
const NO_PERMISSIONS: never[] = [];
const NO_QUEUE: never[] = [];

/**
 * The key that goes with a shortcut's letter: ⌘ on a Mac, Ctrl elsewhere. On a Mac, Ctrl with a letter
 * edits text (Ctrl+K deletes to the end of the line, Ctrl+N goes down a line) and must be left alone.
 */
const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const commandKey = (event: KeyboardEvent): boolean => (IS_MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey);

/** Is a dialog (an artifact, open by name, an enlarged picture) over the page? */
const dialogOpen = (): boolean => document.querySelector('[role="dialog"]') !== null;

/**
 * Is this side panel open but put away, because the row is too narrow for it and another was opened later
 * (see the stylesheet's `data-front` rules)? Then the key or button that would hide it brings it forward instead.
 */
function putAway(panel: ".reader" | ".dock-docked" | ".context-dock"): boolean {
  const element = document.querySelector(`.split:not([hidden]) > ${panel}`);
  return element !== null && getComputedStyle(element).display === "none";
}

/** Where a key was pressed, for the rules in `view-model/keys.ts`. */
function placeOf(target: EventTarget | null): KeyPlace {
  if (!(target instanceof Element)) return "page";
  if (target.closest(".monaco-editor") !== null) return "code-editor";
  if (target instanceof HTMLTextAreaElement && target.matches('textarea[aria-label="Message to Pi"]')) return target.value.trim() === "" ? "empty-composer" : "composer";
  if (target.closest("input, textarea, select, [contenteditable], [role='textbox']") !== null || (target instanceof HTMLElement && target.isContentEditable)) return "field";
  return "page";
}

const keyFacts = (event: KeyboardEvent, conversationShown: boolean): KeyFacts => ({
  handled: event.defaultPrevented,
  repeat: event.repeat,
  composing: event.isComposing,
  dialogOpen: dialogOpen(),
  conversationShown,
  place: placeOf(event.target),
});

/** A thread nothing was done with yet: it has the name every new one gets, and nothing is written in it. */
const untouched = (thread: ThreadInfo, drafts: Drafts): boolean => thread.title === DEFAULT_THREAD_TITLE && thread.activity !== "working" && thread.activity !== "needs-you" && !drafts.has(thread.id);

/** What the conversation's window is given when the server has workspaces and threads. */
interface Chrome {
  hub: HubState;
  thread: ThreadInfo | null;
  view: HubView;
  onView: (view: HubView) => void;
  contextShown: boolean;
  onToggleContext: () => void;
  /** Changes when Dev Tools was asked for while open but put away behind another panel: it comes forward. */
  contextAsked: number;
  /** You left the artifacts panel open: it stays open in the next thread until you close it. */
  dockOpen: boolean;
  onDockOpen: (open: boolean) => void;
  /** The artifact each thread has open in the panel, for as long as the window is open. */
  dockOpened: OpenedArtifacts;
  /** Where you were reading in each thread's conversation, for as long as the window is open. */
  readingPlaces: ReadingPlaces;
  /** What is written and not sent in each thread, for as long as the window is open. */
  drafts: Drafts;
  sidebarShown: boolean;
  onToggleSidebar: () => void;
  onOpenArtifact: (artifact: ArtifactInfo) => void;
  onOpenThread: (threadId: string) => void;
  /** Closes what is shown over the page (an artifact), so the reader underneath can be seen. */
  onCloseOverlays: () => void;
}

export function App({ store, connection }: { store: Store<UiState, UiAction>; connection: Connection }) {
  const ui = useSyncExternalStore(store.subscribe, store.getState);
  // A server for one conversation only (the recording, a throwaway run) sends no list of threads: the window is as it always was.
  if (ui.hub === null) return <Workbench store={store} connection={connection} />;
  return <HubApp store={store} connection={connection} hub={ui.hub} current={ui.current} />;
}

/**
 * The window with workspaces: the sidebar, and beside it one thread's
 * conversation or the knowledge base. Which thread is shown is
 * the server's to say (`ui.current`); everything else here is this window's
 * own view state.
 */
function HubApp({ store, connection, hub, current }: { store: Store<UiState, UiAction>; connection: Connection; hub: HubState; current: string | null }) {
  const [view, setView] = useState<HubView>("conversation");
  const [contextShown, setContextShown] = useState(false);
  const [contextAsked, setContextAsked] = useState(0);
  const toggleContext = useCallback(() => {
    if (putAway(".context-dock")) setContextAsked((n) => n + 1);
    else setContextShown((shown) => !shown);
  }, []);
  const [dockOpen, setDockOpen] = useState(false);
  const [sidebarShown, setSidebarShown] = useState(() => window.innerWidth >= 900);
  // Hidden, the sidebar is shown over the conversation while the pointer is at the left edge or on it.
  const [peek, setPeek] = useState(false);
  const toggleSidebar = useCallback(() => {
    setPeek(false);
    setSidebarShown((shown) => !shown);
  }, []);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [artifact, setArtifact] = useState<ArtifactInfo | null>(null);
  const archiving = useRef(false);
  const dockOpened = useRef<OpenedArtifacts>(new Map());
  const readingPlaces = useRef<ReadingPlaces>(new Map());
  const drafts = useRef<Drafts>(new Map());

  const thread = hub.threads.find((t) => t.id === current) ?? null;
  const openThread = useCallback(
    (threadId: string) => {
      setView("conversation");
      if (window.innerWidth <= 760) setSidebarShown(false); // there the sidebar lies over the conversation
      if (threadId !== current) void connection.call({ kind: "open_thread", threadId }).catch(() => undefined); // the reason is shown in the banner
    },
    [connection, current],
  );
  // A new thread needs no dialog: it starts in a project (the one named, else the open thread's), with that
  // project's folders, and its conversation is shown at once. The first folder is where Pi works; it may change
  // files in the others too, as in a folder linked after the thread began. Its title comes from the first thing asked in it.
  const startThread = useCallback(
    (workspaceId?: string) => {
      const workspace = hub.workspaces.find((w) => w.id === (workspaceId ?? thread?.workspaceId)) ?? hub.workspaces[0];
      const target = workspace?.id ?? NO_FOLDER_WORKSPACE;
      // The one on screen is new and nothing is written in it: that is the new thread.
      if (thread?.workspaceId === target && untouched(thread, drafts.current)) return openThread(thread.id);
      // A linked folder that was deleted or moved is left out; the first one that is there is where Pi works.
      const there = (workspace?.folders ?? []).filter((path) => !workspace?.gone?.includes(path));
      const folders: NewThreadFolder[] = there.slice(0, MAX_THREAD_FOLDERS).map((path) => ({ path, access: "write" }));
      setView("conversation");
      if (window.innerWidth <= 760) setSidebarShown(false);
      void connection.call({ kind: "create_thread", workspaceId: target, title: "", folders }).catch((err: unknown) => window.alert(err instanceof Error ? err.message : String(err)));
    },
    [connection, hub, thread, openThread],
  );
  // You left a new thread with nothing written in it: it goes, as if it had not been started. The server looks for
  // itself whether anything was said in it, or another window shows it.
  const shown = useRef(thread);
  useEffect(() => {
    const left = shown.current;
    if (thread !== null || current === null) shown.current = thread;
    if (left !== null && thread !== null && left.id !== thread.id && untouched(left, drafts.current)) void connection.call({ kind: "drop_unused", threadId: left.id }).catch(() => undefined);
  }, [connection, current, thread]);
  // Keys that work anywhere: ⌘N new thread, ⌘B the context, ⇧⌘B the library, ⇧⌘S sidebar, ⌘1 to ⌘9 a thread, ⌘E the next to review.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // Esc closes the artifact that is open, wherever the focus went (a click on its text takes it out of the
      // dialog's controls). It reaches here only when the dialog itself did not handle it.
      if (event.key === "Escape" && artifact !== null) {
        event.preventDefault();
        event.stopImmediatePropagation(); // and it does not go on to stop Pi's run
        setArtifact(null);
        return;
      }
      if (event.shiftKey && event.key.toLowerCase() === "a" && !event.metaKey && !event.ctrlKey && !event.altKey) {
        // Only from the conversation, outside any text, and not while a menu is open: there "A" is a letter, or
        // the thread that would go is not the one you are looking at.
        const menuOpen = document.querySelector(".side-menu, .dropdown .panel") !== null;
        if (!mayArchive({ ...keyFacts(event, view === "conversation"), menuOpen })) return;
        const next = nextSidebarThread(hub, expanded, current);
        if (!current || archiving.current) return;
        event.preventDefault();
        archiving.current = true;
        // The next thread is shown first; with no other, the page shows none.
        void (next ? connection.call({ kind: "open_thread", threadId: next.id }) : Promise.resolve())
          .then(() => {
            setView("conversation");
            return connection.call({ kind: "archive_thread", threadId: current });
          })
          .catch((err: unknown) => window.alert(err instanceof Error ? err.message : String(err)))
          .finally(() => { archiving.current = false; });
        return;
      }
      if (!commandKey(event) || event.altKey) return;
      const key = event.key.toLowerCase();
      // Under an open dialog the window's shortcuts rest.
      if (dialogOpen()) return;
      if (!event.shiftKey && key === "n") startThread();
      else if (!event.shiftKey && key === "b") toggleContext();
      else if (event.shiftKey && key === "b") setView((now) => (now === "everything" ? "conversation" : "everything"));
      else if (event.shiftKey && key === "s") toggleSidebar();
      else if (!event.shiftKey && key === "e") {
        const first = reviewQueue(hub.threads)[0];
        if (!first) return;
        setView("conversation");
        openThread(first.id);
      } else if (!event.shiftKey && /^[1-9]$/.test(event.key)) {
        const target = numberedThreads(hub, expanded, current)[Number(event.key) - 1];
        if (!target) return;
        openThread(target.id);
      } else return;
      event.preventDefault();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [hub, expanded, current, thread, view, openThread, startThread, toggleSidebar, toggleContext, artifact, connection]);

  const chrome: Chrome = {
    hub,
    thread,
    view,
    onView: setView,
    contextShown,
    onToggleContext: toggleContext,
    contextAsked,
    dockOpen,
    onDockOpen: setDockOpen,
    dockOpened: dockOpened.current,
    readingPlaces: readingPlaces.current,
    drafts: drafts.current,
    sidebarShown,
    onToggleSidebar: toggleSidebar,
    onOpenArtifact: setArtifact,
    onOpenThread: openThread,
    onCloseOverlays: () => setArtifact(null),
  };

  const sidebar = (
    <Sidebar
      hub={hub}
      // The library is a view of its own, not of the open thread: no thread is marked while it is shown.
      current={view === "everything" ? null : current}
      connection={connection}
      expanded={expanded}
      onToggleExpanded={(id) =>
        setExpanded((now) => {
          const next = new Set(now);
          if (!next.delete(id)) next.add(id);
          return next;
        })
      }
      docked={sidebarShown}
      onToggleDock={toggleSidebar}
      onOpenThread={openThread}
      onNewThread={startThread}
      libraryOpen={view === "everything"}
      onLibrary={() => {
        setView((now) => (now === "everything" ? "conversation" : "everything"));
        if (window.innerWidth <= 760) setSidebarShown(false);
      }}
    />
  );

  return (
    <div className="app app-hub">
      {sidebarShown ? (
        sidebar
      ) : (
        // Hidden, it waits at the left edge: point there and it lies over the conversation until the pointer leaves it.
        <div
          className={`sidebar-peek${peek ? " open" : ""}`}
          onMouseEnter={() => setPeek(true)}
          onMouseLeave={(event) => {
            // Not while you are typing in it (renaming a project, naming a new one).
            if (!(document.activeElement instanceof HTMLInputElement && event.currentTarget.contains(document.activeElement))) setPeek(false);
          }}
          onClick={() => setPeek(true)}
        >
          {peek && sidebar}
        </div>
      )}
      {/* A new thread is a new window onto another conversation: the reader starts again, and the message box has that thread's own draft. */}
      <Workbench key={current ?? "none"} store={store} connection={connection} chrome={chrome} />
      {artifact && <ArtifactView artifact={artifact} connection={connection} onClose={() => setArtifact(null)} onOpenThread={openThread} />}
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
  // How far the thread's work got. Read again after each run, and once a run's messages are all in.
  const receipt = useReceipt(connection, ready && runPhase === "idle" && chrome?.thread != null, String(app?.timeline.length ?? 0));
  // A folder was added or removed: its files join or leave the list.
  const folderList = app?.folders.join("\n") ?? "";
  useEffect(() => {
    if (ready) refreshFiles();
  }, [ready, folderList, refreshFiles]);
  const fileIndex = useMemo(() => (files ? buildFileIndex(files, cwd) : null), [files, cwd]);

  // A file name clicked anywhere in the window (the context view, an artifact, a reply) opens here: the
  // conversation comes forward, whatever lies over it closes, and the reader shows the file.
  const chromeRef = useRef(chrome);
  chromeRef.current = chrome;
  useEffect(
    () =>
      registerFileLinks((target) => {
        chromeRef.current?.onCloseOverlays();
        chromeRef.current?.onView("conversation");
        openFile(target);
      }, fileIndex),
    [openFile, fileIndex],
  );

  // What the reader is showing goes with the next prompt, unless switched off.
  const [dockToggle, setDockToggle] = useState(0);
  // Asked for while open but put away behind another panel (a narrow row): brought forward, not hidden.
  const [dockAsked, setDockAsked] = useState(0);
  const [readerAsked, setReaderAsked] = useState(0);
  const toggleDock = useCallback(() => {
    if (putAway(".dock-docked")) setDockAsked((n) => n + 1);
    else setDockToggle((n) => n + 1);
  }, []);
  const [dockStatus, setDockStatus] = useState({ open: false, count: 0, fresh: 0 });
  // What lies on top of the message box: the thread's goal has a choice for you (in the panel instead, when it is open), and the receipt.
  const goalShown = chrome?.thread?.intentAsks === true && !busy && !dockStatus.open;
  const receiptShown = chrome?.thread != null && (chrome.thread.review !== undefined || receipt?.receipt != null);
  const onBox =
    chrome?.thread && (goalShown || receiptShown) ? (
      <>
        {goalShown && <GoalRow key={`goal-${chrome.thread.id}`} thread={chrome.thread} connection={connection} />}
        {receiptShown && <ReceiptLine key={chrome.thread.id} thread={chrome.thread} connection={connection} answer={receipt} />}
      </>
    ) : undefined;
  const [attached, setAttached] = useState(true);
  const viewing = reader.visible && reader.current !== null && reader.current.proposal === undefined ? reader.viewing : null;
  // While Pi works, what you send waits in the conversation's queue instead.
  const send = useCallback(
    (text: string, images: ImageRef[]) =>
      (busy ? connection.queuePrompt : connection.prompt)(
        viewing && attached ? formatViewing(viewing, text) : text,
        images.map((image) => image.ref),
      ),
    [connection, viewing, attached, busy],
  );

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

  const tools = app?.tools ?? NO_TOOLS;

  // This Workbench is drawn anew for each thread (keyed by it), so the thread it shows does not change under it.
  const readingThread = chrome?.thread?.id;
  const drafts = chrome?.drafts;
  const onDraft = useCallback(
    (draft: Draft) => {
      if (readingThread !== undefined && drafts) keepDraft(drafts, readingThread, draft);
    },
    [readingThread, drafts],
  );
  const readingPlaces = chrome?.readingPlaces;
  const onReadingPlace = useCallback(
    (place: ReadingPlace) => {
      if (readingThread !== undefined) readingPlaces?.set(readingThread, place);
    },
    [readingThread, readingPlaces],
  );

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
      // A press that the focused control already used, a held key, or part of composing a character is not ours.
      if (event.repeat || event.isComposing || event.defaultPrevented) return;
      const command = commandKey(event);
      const facts = keyFacts(event, view === "conversation");
      // A dialog over the page has the keyboard. Above all, ⌘↵ in "save snapshot" must not
      // also answer a permission question underneath: that would let a tool call run that nobody looked at.
      if (facts.dialogOpen) return;
      if (event.key === "Escape") {
        // Esc stops the run only when it was not pressed for something else (see `mayStopRun`).
        if (!busy || !mayStopRun(facts)) return;
        event.preventDefault();
        stop();
      } else if (view !== "conversation") {
        // The question, the reader and the files belong to the conversation. In the knowledge
        // base they are not on screen, and a key must not answer a question nobody can see.
        return;
      } else if (command && question && (event.key === "Enter" || event.key.toLowerCase() === "d")) {
        // Answer the open permission question: ⌘↵ allows, ⌘D denies.
        // Not from a text field or the editor, where these keys are the field's own; the message box counts
        // only while it is empty (with a draft, ⌘↵ sends the draft and the question waits).
        if (!mayAnswerQuestion(facts)) return;
        event.preventDefault();
        const offered = question.choices ?? DEFAULT_CHOICES;
        // A folder question has no "once": ⌘↵ allows the folder.
        const allow = offered.includes("once") ? "once" : offered.includes("folder") ? "folder" : undefined;
        const choice = event.key !== "Enter" ? "deny" : event.shiftKey ? undefined : allow;
        if (choice !== undefined) connection.answerPermission(question.requestId, choice);
      } else if (command && !event.shiftKey && event.key.toLowerCase() === "j" && chrome?.thread) {
        event.preventDefault();
        toggleDock(); // ⌘J: the artifacts panel
      } else if (command && event.key === "\\") {
        event.preventDefault();
        if (putAway(".reader")) setReaderAsked((n) => n + 1);
        else readerDispatch({ type: "toggle" });
      } else if (command && !event.shiftKey && event.key.toLowerCase() === "p") {
        event.preventDefault();
        refreshFiles();
        setQuickOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, stop, refreshFiles, question, connection, view, chrome?.thread, toggleDock]);

  // The knowledge base is read again when a run ends: Pi may have saved something.
  const refreshKey = `${runPhase === "idle" ? "idle" : "busy"}:${chrome?.thread?.folders.length ?? 0}`;
  const canAsk = canPrompt(ui);
  // The artifacts panel looks again whenever a tool finishes: Pi saves artifacts with its tools, in the middle of a run.
  const toolsDone = Object.values(tools).filter((run) => run.status === "done").length;
  // The reader reads its open file again when Pi may have changed it: an edit or a write finished, or the run ended (a command may have written).
  const fileChanges = `${Object.values(tools).filter((run) => run.status === "done" && (run.name === "edit" || run.name === "write")).length}:${runPhase === "idle" ? "idle" : "busy"}`;

  // Which side panel was opened last. In a row too narrow for all of them the stylesheet shows only that one
  // beside the conversation (`data-front`), instead of pushing one off the edge of the window.
  const readerShown = reader.visible && reader.current !== null;
  const contextShown = chrome?.thread != null && chrome.contextShown && app !== null;
  // What brings an open panel forward again: a file opened in the reader that is already there, or the panel's
  // own key or button while it is put away.
  const asked: Record<SidePanel, string> = { reader: `${reader.visit}:${readerAsked}`, dock: String(dockAsked), context: String(chrome?.contextAsked ?? 0) };
  const panels = useRef<{ order: SidePanel[]; asked: Record<SidePanel, string> }>({ order: [], asked });
  const before = panels.current;
  panels.current = {
    order: panelOrder(before.order, { reader: readerShown, dock: dockStatus.open, context: contextShown }, (["reader", "dock", "context"] as const).find((panel) => asked[panel] !== before.asked[panel])),
    asked,
  };

  return (
    <div className={chrome ? "main" : "app"}>
      <Header ui={ui} connection={connection} busy={busy} chrome={chrome} artifacts={chrome?.thread && app !== null && view === "conversation" ? { ...dockStatus, asks: chrome.thread.intentAsks === true, onToggle: toggleDock } : undefined} />
      <Banners ui={ui} onRestart={connection.restartAgent} onDismissError={() => store.dispatch({ type: "dismiss_error" })} />
      {chrome && view === "everything" && <Library hub={chrome.hub} connection={connection} refreshKey={refreshKey} onOpenThread={chrome.onOpenThread} />}
      {chrome && chrome.thread === null && view === "conversation" && (
        <div className="no-thread">
          <p>No thread is open.</p>
          <p className="panel-sub">Choose one in the sidebar, or press ⌘N to start a new one.</p>
        </div>
      )}
      {/* The conversation stays in the page while another view is shown, so a half-typed prompt is still there on return. */}
      <div className="split" data-front={frontPanel(panels.current.order)} hidden={view !== "conversation" || (chrome !== undefined && chrome.thread === null)}>
        <div className="chat">
          <Timeline
            items={app?.timeline ?? []}
            noFolder={app?.project.noFolder === true}
            tools={tools}
            permissions={permissions}
            onPermission={connection.answerPermission}
            answering={isPending(ui, "permission")}
            onOpenFile={openFile}
            fileIndex={fileIndex}
            cwd={cwd}
            run={app?.run ?? null}
            loaded={app !== null}
            place={readingThread ? chrome?.readingPlaces.get(readingThread) : undefined}
            onPlace={onReadingPlace}
          />
          <Composer canSend={canPrompt(ui)} canQueue={canQueue(ui)} queue={app?.queue ?? NO_QUEUE} queuePaused={app?.queuePaused ?? false} onUnqueue={connection.unqueuePrompt} onSendNow={connection.sendQueuedNow} onResumeQueue={connection.resumeQueue} busy={busy} stopping={stopping} onSend={send} onStop={stop} viewing={viewing} attached={attached} imageInput={ui.app?.session?.model?.imageInput} onToggleAttached={() => setAttached((on) => !on)} settings={<ComposerSettings ui={ui} connection={connection} busy={busy} chrome={chrome} />} draft={readingThread ? chrome?.drafts.get(readingThread) : undefined} onDraft={onDraft} review={onBox} />
        </div>
        {readerShown && reader.current && <Reader state={reader} dispatch={readerDispatch} ask={connection.query} proposalOf={proposalOf} cwd={cwd} changeSignal={fileChanges} />}
        {chrome?.thread && app !== null && <ArtifactDock thread={chrome.thread} connection={connection} signal={`${refreshKey}:${toolsDone}`} toggleSignal={dockToggle} onStatus={setDockStatus} startOpen={chrome.dockOpen} onOpenChange={chrome.onDockOpen} openedByThread={chrome.dockOpened} />}
        {contextShown && chrome?.thread && app !== null && <ContextDock key={chrome.thread.id} hub={chrome.hub} thread={chrome.thread} connection={connection} app={app} refreshKey={refreshKey} onOpenArtifact={chrome.onOpenArtifact} onClose={chrome.onToggleContext} />}
      </div>
      {quickOpen && <QuickOpen files={files} onPick={(path) => openFile({ path })} onClose={() => setQuickOpen(false)} />}
    </div>
  );
}
