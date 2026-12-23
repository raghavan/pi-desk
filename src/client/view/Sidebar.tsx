import { useRef, useState } from "react";
import { NO_FOLDER_WORKSPACE, reviewQueue } from "../../shared/hub.ts";
import type { HubState, ThreadInfo, WorkspaceInfo } from "../../shared/hub.ts";
import type { Connection } from "../net/connection.ts";
import { getPref, setPref } from "../net/prefs.ts";
import { relativeTime } from "../view-model/header.ts";
import { useDismiss } from "./dismiss.ts";
import { ACTIVITY_LABEL, THREADS_SHOWN, activityTone, numberedThreads, sidebarGroups, threadWhere, tildePath, visibleThreads } from "../view-model/hub.ts";

export interface SidebarProps {
  hub: HubState;
  current: string | null;
  connection: Connection;
  /** Workspaces whose whole list of threads is shown. */
  expanded: ReadonlySet<string>;
  onToggleExpanded: (workspaceId: string) => void;
  /** Docked beside the conversation, or shown over it for as long as the pointer is on it. */
  docked: boolean;
  /** Dock it, or hide it. */
  onToggleDock: () => void;
  onOpenThread: (threadId: string) => void;
  onNewThread: (workspaceId?: string) => void;
  /** Is the library (what every thread saved) the view shown? */
  libraryOpen: boolean;
  onLibrary: () => void;
}

const WIDTH_KEY = "pi-desk.sidebar-width";
const MIN_WIDTH = 200;
const MAX_WIDTH = 560;
/** What the stylesheet gives it (17.5rem) until it is dragged. */
const DEFAULT_WIDTH = 280;

const rememberedWidth = (): number | undefined => {
  const saved = getPref(WIDTH_KEY);
  const width = Number(saved);
  return saved !== null && Number.isFinite(width) && width >= MIN_WIDTH && width <= MAX_WIDTH ? width : undefined;
};

/**
 * Every workspace and its threads. A thread's dot says what its Pi is doing,
 * so a thread that finished or is waiting for an answer shows while you are
 * in another.
 */
export function Sidebar(props: SidebarProps) {
  const { hub, current, connection } = props;
  const groups = sidebarGroups(hub);
  const numbered = numberedThreads(hub, props.expanded, current);
  const queue = reviewQueue(hub.threads);
  const now = Date.now();
  // Its right edge can be dragged; the width is kept for this and later sessions. Double-click puts the default back.
  const nav = useRef<HTMLElement>(null);
  const drag = useRef<{ pointerId: number; x: number; width: number } | null>(null);
  const [width, setWidth] = useState(rememberedWidth);
  const [resizing, setResizing] = useState(false);
  const resize = (next: number | undefined) => {
    const width = next === undefined ? undefined : Math.round(Math.min(MAX_WIDTH, Math.max(0, window.innerWidth - 320), Math.max(MIN_WIDTH, next)));
    setWidth(width);
    setPref(WIDTH_KEY, width === undefined ? null : String(width));
  };
  const endDrag = () => {
    drag.current = null;
    setResizing(false);
  };
  return (
    <nav ref={nav} className="sidebar" style={width === undefined ? undefined : { width }} aria-label="Projects and threads">
      <div
        className="sidebar-resize"
        role="separator"
        aria-label="Resize the sidebar"
        aria-orientation="vertical"
        aria-valuemin={MIN_WIDTH}
        aria-valuemax={MAX_WIDTH}
        aria-valuenow={width ?? DEFAULT_WIDTH}
        aria-valuetext={width === undefined ? "Default width" : `${width} pixels`}
        tabIndex={0}
        title="Drag to resize; double-click to reset"
        onDoubleClick={() => resize(undefined)}
        onPointerDown={(event) => {
          if (event.button !== 0 || !nav.current) return;
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { pointerId: event.pointerId, x: event.clientX, width: nav.current.getBoundingClientRect().width };
          setResizing(true);
        }}
        onPointerMove={(event) => {
          const start = drag.current;
          if (start?.pointerId === event.pointerId) resize(start.width + event.clientX - start.x);
        }}
        onPointerUp={(event) => {
          if (drag.current?.pointerId !== event.pointerId) return;
          event.currentTarget.releasePointerCapture(event.pointerId);
          endDrag();
        }}
        onLostPointerCapture={endDrag}
        onPointerCancel={endDrag}
        onKeyDown={(event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          resize((nav.current?.getBoundingClientRect().width ?? DEFAULT_WIDTH) + (event.key === "ArrowRight" ? 32 : -32));
        }}
      />
      {resizing && <div className="dock-resize-shield" />}
      <div className="sidebar-top">
        <span className="spacer" />
        {queue.length > 0 && (
          <button
            type="button"
            className="review-chip"
            title={`${queue.length} waiting for review: open the one that has waited longest (⌘E)`}
            aria-label={`${queue.length} ${queue.length === 1 ? "thread waits" : "threads wait"} for review. Open the one that has waited longest.`}
            onClick={() => props.onOpenThread(queue[0]!.id)}
          >
            Review
            <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true">
              <path d="M2.5 6h7M6.5 3l3 3-3 3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        )}
        <button type="button" className="side-icon side-dock" title={props.docked ? "Hide the sidebar (⇧⌘S). Point at the left edge to see it again." : "Keep the sidebar open (⇧⌘S)"} aria-label={props.docked ? "Hide the sidebar" : "Keep the sidebar open"} aria-pressed={props.docked} onClick={props.onToggleDock}>
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
            <rect x="1.5" y="2.5" width="13" height="11" rx="2" fill="none" stroke="currentColor" strokeWidth="1.3" />
            <rect x="1.5" y="2.5" width="4.5" height="11" rx="2" fill="currentColor" opacity={props.docked ? 0.85 : 0.3} />
          </svg>
        </button>
      </div>
      <div className="sidebar-list">
        {groups.length === 0 && (
          <p className="side-note">{hub.workspaces.length === 0 ? "No project yet. Make one below, or open a folder with File → Open Folder." : "No open thread. Start one with ⌘N, or restore one from the Library."}</p>
        )}
        {groups.map((group) => (
          <Workspace
            key={group.workspace.id}
            workspace={group.workspace}
            threads={visibleThreads(group, props.expanded.has(group.workspace.id), current)}
            depth={group.depth}
            total={group.threads.length}
            expanded={props.expanded.has(group.workspace.id)}
            current={current}
            numbered={numbered}
            queue={queue}
            now={now}
            hub={hub}
            connection={connection}
            onToggleExpanded={() => props.onToggleExpanded(group.workspace.id)}
            onOpenThread={props.onOpenThread}
            onNewThread={() => props.onNewThread(group.workspace.id)}
          />
        ))}
      </div>
      <NewWorkspace hub={hub} connection={connection} />
      <button type="button" className={`side-action side-library${props.libraryOpen ? " current" : ""}`} aria-pressed={props.libraryOpen} title="Everything your threads have saved to the knowledge base, and the threads you archived" onClick={props.onLibrary}>
        <span>Library</span>
        <kbd>⇧⌘B</kbd>
      </button>
    </nav>
  );
}

interface WorkspaceProps {
  workspace: WorkspaceInfo;
  threads: ThreadInfo[];
  depth: ReadonlyMap<string, number>;
  total: number;
  expanded: boolean;
  current: string | null;
  numbered: ThreadInfo[];
  /** The threads waiting for review, in order: each shows its place in the queue instead of its dot. */
  queue: ThreadInfo[];
  now: number;
  hub: HubState;
  connection: Connection;
  onToggleExpanded: () => void;
  onOpenThread: (threadId: string) => void;
  onNewThread: () => void;
}

/** Send a request and say why if it is refused: these are things you asked for by name. */
function ask(connection: Connection, msg: Parameters<Connection["call"]>[0]): void {
  void connection.call(msg).catch((err: unknown) => window.alert(err instanceof Error ? err.message : String(err)));
}

/** How far in the deepest branch is drawn. Deeper ones line up with it. */
const MAX_INDENT = 4;

function Workspace({ workspace, threads, depth, total, expanded, current, numbered, queue, now, hub, connection, onToggleExpanded, onOpenThread, onNewThread }: WorkspaceProps) {
  const [menu, setMenu] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const [threadMenu, setThreadMenu] = useState<string | null>(null);
  // Both menus close on Esc and on a press anywhere else, as the header's menus do. Esc is theirs alone:
  // neither menu ever has the focus, so a handler on the menu itself would not hear it, and the window would stop Pi's run.
  const more = useRef<HTMLButtonElement>(null);
  useDismiss(menu, () => setMenu(false), (target) => target.closest(".side-menu") !== null || more.current?.contains(target) === true);
  useDismiss(threadMenu !== null, () => setThreadMenu(null), (target) => target.closest(".side-menu") !== null);
  const fixed = workspace.id === NO_FOLDER_WORKSPACE;
  return (
    <section className="side-workspace" aria-label={workspace.name}>
      <div className="side-heading">
        {renaming === null ? (
          <h2 title={workspace.folders.map(tildePath).join("\n") || "Conversations without a folder"}>{workspace.name}</h2>
        ) : (
          <form
            className="side-form"
            onSubmit={(event) => {
              event.preventDefault();
              if (renaming.trim() !== "") void connection.call({ kind: "rename_workspace", workspaceId: workspace.id, name: renaming.trim() }).catch(() => undefined);
              setRenaming(null);
            }}
          >
            <input autoFocus value={renaming} aria-label="Project name" maxLength={120} onChange={(event) => setRenaming(event.target.value)} onBlur={() => setRenaming(null)} onKeyDown={(event) => event.key === "Escape" && (event.stopPropagation(), setRenaming(null))} />
          </form>
        )}
        <button type="button" className="side-icon" title={`New thread in ${workspace.name}`} aria-label={`New thread in ${workspace.name}`} onClick={onNewThread}>
          +
        </button>
        {!fixed && (
          <button ref={more} type="button" className="side-icon" title="Rename, link or unlink a folder, remove" aria-label={`More for ${workspace.name}`} aria-expanded={menu} onClick={() => setMenu(!menu)}>
            ⋯
          </button>
        )}
      </div>
      {menu && (
        <div className="side-menu">
          <button
            type="button"
            onClick={() => {
              setMenu(false);
              setRenaming(workspace.name);
            }}
          >
            Rename…
          </button>
          <button
            type="button"
            onClick={() => {
              setMenu(false);
              if (hub.folderDialog) void connection.call({ kind: "choose_workspace_folder", workspaceId: workspace.id }).catch(() => undefined);
              else setAdding("");
            }}
          >
            Link a folder…
          </button>
          {workspace.folders.map((folder) => {
            const gone = workspace.gone?.includes(folder) ?? false;
            return (
              <button
                key={folder}
                type="button"
                title={`${folder}\nThreads that already use it keep it.`}
                onClick={() => {
                  setMenu(false);
                  ask(connection, { kind: "remove_workspace_folder", workspaceId: workspace.id, path: folder });
                }}
              >
                Unlink {tildePath(folder)}
                {gone ? " (gone)" : ""}
              </button>
            );
          })}
          <button
            type="button"
            onClick={() => {
              setMenu(false);
              if (window.confirm(`Remove "${workspace.name}" and its threads from Pi Desk?\n\nNothing is deleted: the folders, Pi's sessions, worktrees and artifacts stay where they are.`)) ask(connection, { kind: "remove_workspace", workspaceId: workspace.id });
            }}
          >
            Remove from Pi Desk…
          </button>
        </div>
      )}
      {adding !== null && (
        <form
          className="side-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (adding.trim() !== "") void connection.call({ kind: "add_workspace_folder", workspaceId: workspace.id, path: adding.trim() }).catch(() => undefined);
            setAdding(null);
          }}
        >
          <input autoFocus value={adding} placeholder="/full/path/to/a/folder" aria-label={`Folder to link to ${workspace.name}`} onChange={(event) => setAdding(event.target.value)} onBlur={() => setAdding(null)} onKeyDown={(event) => event.key === "Escape" && (event.stopPropagation(), setAdding(null))} />
        </form>
      )}
      <ul className="side-threads">
        {threads.map((thread) => {
          const number = numbered.indexOf(thread) + 1;
          const place = queue.indexOf(thread) + 1;
          const tone = activityTone(thread.activity);
          const isCurrent = thread.id === current;
          const level = Math.min(depth.get(thread.id) ?? 0, MAX_INDENT);
          const menuOpen = threadMenu === thread.id;
          const next = hub.threads.find((t) => t.id !== thread.id);
          const pick = (run: () => void) => () => {
            setThreadMenu(null);
            run();
          };
          return (
            <li key={thread.id} className="side-thread-item">
              <div
                className={`side-thread${isCurrent ? " current" : ""}`}
                style={level > 0 ? { marginLeft: `${level * 0.85}rem` } : undefined}
                onContextMenu={(event) => {
                  event.preventDefault();
                  setThreadMenu(menuOpen ? null : thread.id);
                }}
              >
                <button type="button" className="side-thread-open" aria-current={isCurrent ? "true" : undefined} title={`${thread.title}\n${thread.intent?.text ? `${thread.intent.text}\n` : ""}${place > 0 ? `waiting for review (${place} of ${queue.length})` : ACTIVITY_LABEL[thread.activity]}${number > 0 ? `\n⌘${number}` : ""}\nRight-click to archive or fork`} onClick={() => onOpenThread(thread.id)}>
                  {place > 0 && thread.activity !== "working" && thread.activity !== "needs-you" ? (
                    <span className="review-place" role="img" aria-label={`Waiting for review, ${place} of ${queue.length}`}>
                      {place}
                    </span>
                  ) : (
                    <span className={`dot dot-${tone}${thread.activity === "working" ? " dot-pulse" : ""}`} role="img" aria-label={ACTIVITY_LABEL[thread.activity]} />
                  )}
                  <span className="side-thread-text">
                    <span className="side-thread-title">
                      <span className="side-thread-name">{thread.title}</span>
                      {thread.intentAsks && (
                        <span className="side-goal" role="img" aria-label="Its goal has a choice for you" title="Its goal has a choice for you">
                          ⇄
                        </span>
                      )}
                      {thread.activity === "needs-you" && <span className="side-badge">needs you</span>}
                      {thread.activity === "crashed" && <span className="side-badge side-badge-bad">crashed</span>}
                    </span>
                    <span className="side-thread-sub">
                      {level > 0 ? "↳ " : ""}
                      {threadWhere(thread)} · {relativeTime(thread.lastActive, now)}
                    </span>
                  </span>
                </button>
              </div>
              {menuOpen && (
                <div className="side-menu side-thread-menu" role="menu" aria-label={`Actions for ${thread.title}`}>
                  <button
                    type="button"
                    role="menuitem"
                    title="Take it off the list. Nothing is deleted."
                    onClick={pick(() => {
                      // The open thread: show another first, if there is one. Without one the page shows none.
                      const leave = isCurrent && next ? connection.call({ kind: "open_thread", threadId: next.id }) : Promise.resolve();
                      void leave.then(() => connection.call({ kind: "archive_thread", threadId: thread.id })).catch((err: unknown) => window.alert(err instanceof Error ? err.message : String(err)));
                    })}
                  >
                    Archive
                  </button>
                  <button type="button" role="menuitem" title="A new thread that begins with this conversation so far. Both work in the same folders." onClick={pick(() => ask(connection, { kind: "branch_thread", threadId: thread.id }))}>
                    Fork
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {total > THREADS_SHOWN && (
        <button type="button" className="side-more" onClick={onToggleExpanded}>
          {expanded ? "Show fewer" : `Show all ${total}`}
        </button>
      )}
    </section>
  );
}

/** A new project. In the app: the folder dialog, and the project is named after the folder. In a browser: a name and a path. */
function NewWorkspace({ hub, connection }: { hub: HubState; connection: Connection }) {
  const [typing, setTyping] = useState(false);
  const [name, setName] = useState("");
  const [path, setPath] = useState("");
  const close = () => {
    setTyping(false);
    setName("");
    setPath("");
  };
  if (!typing) {
    return (
      <button type="button" className="side-action side-quiet" title="Start a fresh thread in a new or existing project." onClick={() => (hub.folderDialog ? void connection.call({ kind: "choose_workspace_folder" }).catch(() => undefined) : setTyping(true))}>
        <span>+ Open project</span>
      </button>
    );
  }
  return (
    <form
      className="side-form side-form-block"
      onSubmit={(event) => {
        event.preventDefault();
        if (name.trim() !== "") void connection.call(path.trim() === "" ? { kind: "create_workspace", name: name.trim() } : { kind: "create_workspace", name: name.trim(), folder: path.trim() }).catch(() => undefined);
        close();
      }}
      onKeyDown={(event) => event.key === "Escape" && (event.stopPropagation(), close())}
    >
      <input autoFocus value={name} placeholder="Project name" aria-label="Project name" maxLength={120} onChange={(event) => setName(event.target.value)} />
      <input value={path} placeholder="/full/path/to/its/first/folder" aria-label="First folder of the project" onChange={(event) => setPath(event.target.value)} />
      <span className="side-form-buttons">
        <button type="submit" className="btn btn-send" disabled={name.trim() === ""}>
          Open
        </button>
        <button type="button" className="btn btn-quiet" onClick={close}>
          Cancel
        </button>
      </span>
    </form>
  );
}
