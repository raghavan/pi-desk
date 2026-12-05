import { useCallback, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from "react";
import type { ToolRun } from "../../shared/state/app-state.ts";
import type { ImageRef } from "../../shared/images.ts";
import { formatViewing } from "../../shared/viewing.ts";
import type { Connection } from "../net/connection.ts";
import type { Store } from "../state/store.ts";
import { initialReaderState, readerReducer } from "../state/reader-reducer.ts";
import type { ReaderTarget } from "../state/reader-reducer.ts";
import { canPrompt, isBusy, isPending } from "../state/ui-reducer.ts";
import { buildFileIndex } from "../view-model/linkify.ts";
import { cardFile, parseOpenHash } from "../view-model/links.ts";
import type { UiAction, UiState } from "../state/ui-reducer.ts";
import { Banners } from "./Banners.tsx";
import { Composer } from "./Composer.tsx";
import { Header } from "./Header.tsx";
import type { ProposalInfo } from "./ProposalDiff.tsx";
import { QuickOpen } from "./QuickOpen.tsx";
import { Reader } from "./Reader.tsx";
import { Timeline } from "./Timeline.tsx";

const NO_TOOLS: Record<string, ToolRun> = {};
const NO_PERMISSIONS: never[] = [];

export function App({ store, connection }: { store: Store<UiState, UiAction>; connection: Connection }) {
  const ui = useSyncExternalStore(store.subscribe, store.getState);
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
      const command = event.metaKey || event.ctrlKey;
      if (event.key === "Escape" && busy) {
        event.preventDefault();
        stop();
      } else if (command && question && (event.key === "Enter" || event.key.toLowerCase() === "d")) {
        // Answer the open permission question: ⌘↵ allow once, ⇧⌘↵ allow for the session, ⌘D deny.
        event.preventDefault();
        connection.answerPermission(question.requestId, event.key === "Enter" ? (event.shiftKey ? "session" : "once") : "deny");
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
  }, [busy, stop, refreshFiles, question, connection]);

  return (
    <div className="app">
      <Header ui={ui} connection={connection} busy={busy} />
      <Banners ui={ui} onRestart={connection.restartAgent} onDismissError={() => store.dispatch({ type: "dismiss_error" })} />
      <div className="split">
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
          <Composer canSend={canPrompt(ui)} busy={busy} stopping={stopping} onSend={send} onStop={stop} viewing={viewing} attached={attached} imageInput={ui.app?.session?.model?.imageInput} onToggleAttached={() => setAttached((on) => !on)} focusSignal={focusSignal} />
        </div>
        {reader.visible && reader.current && <Reader state={reader} dispatch={readerDispatch} ask={connection.query} proposalOf={proposalOf} onAskPi={askPi} cwd={cwd} />}
      </div>
      {quickOpen && <QuickOpen files={files} onPick={(path) => openFile({ path })} onClose={() => setQuickOpen(false)} />}
    </div>
  );
}
