import { useEffect, useState } from "react";
import { NO_FOLDER_WORKSPACE } from "../../shared/hub.ts";
import type { HubState, ThreadInfo, WorkspaceInfo } from "../../shared/hub.ts";
import type { Connection } from "../net/connection.ts";
import { relativeTime } from "../view-model/header.ts";
import { ACTIVITY_LABEL, THREADS_SHOWN, activityTone, numberedThreads, sidebarGroups, threadWhere, tildePath, visibleThreads } from "../view-model/hub.ts";

export interface SidebarProps {
  hub: HubState;
  current: string | null;
  connection: Connection;
  /** Workspaces whose whole list of threads is shown. */
  expanded: ReadonlySet<string>;
  onToggleExpanded: (workspaceId: string) => void;
  libraryOpen: boolean;
  onHide: () => void;
  onOpenThread: (threadId: string) => void;
  onNewThread: (workspaceId?: string) => void;
  onJump: () => void;
  onLibrary: () => void;
}

/**
 * Every workspace and its threads. A thread's dot says what its Pi is doing,
 * so a thread that finished or is waiting for an answer shows while you are
 * in another.
 */
export function Sidebar(props: SidebarProps) {
  const { hub, current, connection } = props;
  const groups = sidebarGroups(hub);
  const numbered = numberedThreads(hub, props.expanded, current);
  const now = Date.now();
  return (
    <nav className="sidebar" aria-label="Workspaces and threads">
      <div className="sidebar-top">
        <span className="brand">π desk</span>
        <span className="spacer" />
        <button type="button" className="side-icon" title="Hide the sidebar (⇧⌘S)" aria-label="Hide the sidebar" onClick={props.onHide}>
          ×
        </button>
      </div>
      <button type="button" className="side-action" onClick={props.onJump}>
        <span>Jump to…</span>
        <kbd>⌘K</kbd>
      </button>
      <button type="button" className="side-action" onClick={() => props.onNewThread()}>
        <span>+ New thread</span>
        <kbd>⌘N</kbd>
      </button>
      <div className="sidebar-list">
        {groups.length === 0 && <p className="side-note">No workspace yet. Make one below, or open a folder with File → Open Folder.</p>}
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
      <button type="button" className={`side-action${props.libraryOpen ? " current" : ""}`} aria-pressed={props.libraryOpen} onClick={props.onLibrary}>
        <span>Knowledge base</span>
        <kbd>⌘B</kbd>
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

function Workspace({ workspace, threads, depth, total, expanded, current, numbered, now, hub, connection, onToggleExpanded, onOpenThread, onNewThread }: WorkspaceProps) {
  const [menu, setMenu] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const [threadMenu, setThreadMenu] = useState<string | null>(null);
  useEffect(() => {
    if (threadMenu === null) return;
    const close = (event: MouseEvent) => {
      if (!(event.target instanceof Element) || !event.target.closest(".side-menu")) setThreadMenu(null);
    };
    document.addEventListener("click", close);
    return () => document.removeEventListener("click", close);
  }, [threadMenu]);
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
            <input autoFocus value={renaming} aria-label="Workspace name" maxLength={120} onChange={(event) => setRenaming(event.target.value)} onBlur={() => setRenaming(null)} onKeyDown={(event) => event.key === "Escape" && (event.stopPropagation(), setRenaming(null))} />
          </form>
        )}
        <button type="button" className="side-icon" title={`New thread in ${workspace.name}`} aria-label={`New thread in ${workspace.name}`} onClick={onNewThread}>
          +
        </button>
        {!fixed && (
          <button type="button" className="side-icon" title="Rename, add a folder, remove" aria-label={`More for ${workspace.name}`} aria-expanded={menu} onClick={() => setMenu(!menu)}>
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
            Add a folder…
          </button>
          <button
            type="button"
            onClick={() => {
              setMenu(false);
              if (window.confirm(`Remove "${workspace.name}" and its threads from Pi Desk?\n\nNothing is deleted: the folders, Pi's sessions, worktrees and artifacts stay where they are.`)) void connection.call({ kind: "remove_workspace", workspaceId: workspace.id }).catch(() => undefined);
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
          <input autoFocus value={adding} placeholder="/full/path/to/a/folder" aria-label={`Folder to add to ${workspace.name}`} onChange={(event) => setAdding(event.target.value)} onBlur={() => setAdding(null)} onKeyDown={(event) => event.key === "Escape" && (event.stopPropagation(), setAdding(null))} />
        </form>
      )}
      {threads.length === 0 && <p className="side-note">No thread yet.</p>}
      <ul className="side-threads">
        {threads.map((thread) => {
          const number = numbered.indexOf(thread) + 1;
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
                <button type="button" className="side-thread-open" aria-current={isCurrent ? "true" : undefined} title={`${thread.title}\n${ACTIVITY_LABEL[thread.activity]}${number > 0 ? `\n⌘${number}` : ""}\nRight-click to archive or fork`} onClick={() => onOpenThread(thread.id)}>
                  <span className={`dot dot-${tone}${thread.activity === "working" ? " dot-pulse" : ""}`} role="img" aria-label={ACTIVITY_LABEL[thread.activity]} />
                  <span className="side-thread-text">
                    <span className="side-thread-title">
                      <span className="side-thread-name">{thread.title}</span>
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
                <div className="side-menu side-thread-menu" role="menu" aria-label={`Actions for ${thread.title}`} onKeyDown={(event) => event.key === "Escape" && (event.stopPropagation(), setThreadMenu(null))}>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={isCurrent && next === undefined}
                    title="Take it off the list. Nothing is deleted."
                    onClick={pick(() => {
                      // The open thread cannot be archived: show another first.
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

/** In the app: the folder dialog, and the workspace is named after the folder. In a browser: a name and a path. */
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
      <button type="button" className="side-action side-quiet" title="A workspace is a project: a name and the folders (repositories) its threads may use." onClick={() => (hub.folderDialog ? void connection.call({ kind: "choose_workspace_folder" }).catch(() => undefined) : setTyping(true))}>
        <span>+ New workspace</span>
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
      <input autoFocus value={name} placeholder="Workspace name" aria-label="Workspace name" maxLength={120} onChange={(event) => setName(event.target.value)} />
      <input value={path} placeholder="/full/path/to/its/first/folder" aria-label="First folder of the workspace" onChange={(event) => setPath(event.target.value)} />
      <span className="side-form-buttons">
        <button type="submit" className="btn btn-send" disabled={name.trim() === ""}>
          Create
        </button>
        <button type="button" className="btn btn-quiet" onClick={close}>
          Cancel
        </button>
      </span>
    </form>
  );
}
