import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { describeRule } from "../../pi-extension/internet.ts";
import { folderName, parsePromptNotes } from "../../shared/folders.ts";
import type { HubState, ThreadInfo } from "../../shared/hub.ts";
import type { PermissionMode, RuleScope } from "../../shared/permission-wire.ts";
import type { PermissionSetup } from "../../shared/state/app-state.ts";
import type { ModelsAnswer, SessionSummary } from "../../shared/queries.ts";
import { parseViewing } from "../../shared/viewing.ts";
import type { Connection } from "../net/connection.ts";
import type { UiState } from "../state/ui-reducer.ts";
import { groupModels, relativeTime, sessionTitle, usageSummary } from "../view-model/header.ts";
import { folderLabel, tildePath } from "../view-model/hub.ts";
import { plural } from "../view-model/tool-card.ts";

type Open = "sessions" | "model" | "permissions" | null;

/**
 * The folders added to this conversation, and the way to add one. In the Mac
 * app the button opens the Mac's folder dialog. In a browser there is no such
 * dialog to ask, so the button turns into a box for the folder's path.
 */
function Folders({ folders, dialog, connection }: { folders: string[]; dialog: boolean; connection: Connection }) {
  return (
    <span className="folders">
      {folders.map((folder) => (
        <span key={folder} className="folder-chip" title={folder}>
          {folderName(folder)}
          <button type="button" className="folder-remove" aria-label={`Remove ${folder} from this conversation`} title="Remove from this conversation" onClick={() => connection.removeFolder(folder)}>
            ×
          </button>
        </span>
      ))}
      <AddFolder dialog={dialog} connection={connection} />
    </span>
  );
}

/** "+ folder": the Mac's dialog in the app, a box for the path in a browser. */
function AddFolder({ dialog, connection }: { dialog: boolean; connection: Connection }) {
  const [typing, setTyping] = useState(false);
  const [path, setPath] = useState("");
  const close = () => {
    setTyping(false);
    setPath("");
  };
  if (!typing) {
    return (
      <button type="button" className="folder-add" title="Let Pi work in another folder too. Folders can be added and removed at any time." onClick={() => (dialog ? connection.chooseFolder() : setTyping(true))}>
        + folder
      </button>
    );
  }
  return (
    <form
      className="folder-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (path.trim() !== "") connection.addFolder(path.trim());
        close();
      }}
    >
      <input
        autoFocus
        value={path}
        placeholder="/full/path/to/a/folder"
        aria-label="Folder to add to this conversation"
        onChange={(event) => setPath(event.target.value)}
        onBlur={close}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.stopPropagation(); // Esc here closes the box; it must not also stop a run
          close();
        }}
      />
    </form>
  );
}

/**
 * The folders of a thread, each with what Pi may do there. Pi's working
 * folder comes first and is always writable. An added folder can be switched
 * between "read" and "write" at any time, also while Pi is working, and
 * removed. The knowledge base folders are shown and cannot be removed.
 */
function ThreadFolders({ thread, dialog, connection }: { thread: ThreadInfo; dialog: boolean; connection: Connection }) {
  return (
    <span className="folders">
      {thread.folders.map((folder) => {
        const label = folderLabel(folder);
        const where = `${tildePath(folder.path)}${folder.worktree ? `\nA worktree of ${tildePath(folder.worktree.repo)}` : ""}`;
        if (folder.role === "notes" || folder.role === "work") {
          return (
            <span key={folder.path} className="folder-chip folder-chip-kb" title={`${where}\n${folder.role === "notes" ? "The project's notes in the knowledge base. Pi may read them." : "This thread's place in the knowledge base. Pi may save artifacts here."}`}>
              {label} <span className="folder-access">{folder.access}</span>
            </span>
          );
        }
        return (
          <span key={folder.path} className={`folder-chip${folder.role === "primary" ? " folder-chip-primary" : ""}`} title={`${where}${folder.role === "primary" ? "\nPi's working folder" : ""}`}>
            {label}
            {folder.worktree && <span className="folder-branch">{folder.worktree.branch}</span>}
            {folder.role === "primary" ? (
              <span className="folder-access">write</span>
            ) : (
              <>
                <button
                  type="button"
                  className="folder-access folder-access-button"
                  aria-label={`${label}: Pi may ${folder.access === "write" ? "read and change" : "only read"} it. Switch to ${folder.access === "write" ? "read only" : "read and write"}.`}
                  title={folder.access === "write" ? "Pi may change files here. Click to make it read only." : "Pi may only read here. Click to let it change files."}
                  onClick={() => void connection.call({ kind: "set_folder_access", path: folder.path, access: folder.access === "write" ? "read" : "write" }).catch(() => undefined)}
                >
                  {folder.access}
                </button>
                <button type="button" className="folder-remove" aria-label={`Remove ${label} from this thread`} title="Remove from this thread" onClick={() => connection.removeFolder(folder.path)}>
                  ×
                </button>
              </>
            )}
          </span>
        );
      })}
      <AddFolder dialog={dialog} connection={connection} />
    </span>
  );
}

/** The thread's title. Click it to rename the thread. */
function ThreadTitle({ thread, connection }: { thread: ThreadInfo; connection: Connection }) {
  const [editing, setEditing] = useState<string | null>(null);
  if (editing === null) {
    return (
      <button type="button" className="header-button thread-title" title="Rename this thread" onClick={() => setEditing(thread.title)}>
        <span className="header-button-label">{thread.title}</span>
      </button>
    );
  }
  return (
    <form
      className="folder-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (editing.trim() !== "" && editing.trim() !== thread.title) void connection.call({ kind: "rename_thread", threadId: thread.id, title: editing.trim() }).catch(() => undefined);
        setEditing(null);
      }}
    >
      <input
        autoFocus
        value={editing}
        maxLength={120}
        aria-label="Thread title"
        onChange={(event) => setEditing(event.target.value)}
        onBlur={() => setEditing(null)}
        onFocus={(event) => event.target.select()}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.stopPropagation();
          setEditing(null);
        }}
      />
    </form>
  );
}

export type HubView = "conversation" | "overview" | "library";

/** What the header shows when the server has workspaces and threads. */
export interface HeaderChrome {
  hub: HubState;
  thread: ThreadInfo | null;
  view: HubView;
  onView: (view: HubView) => void;
  sidebarShown: boolean;
  onToggleSidebar: () => void;
}

export function Header({ ui, connection, busy, chrome }: { ui: UiState; connection: Connection; busy: boolean; chrome?: HeaderChrome | undefined }) {
  const app = ui.app;
  const status = statusOf(ui);
  const model = app?.session?.model;
  const usage = usageSummary(app?.usage ?? null);
  const [open, setOpen] = useState<Open>(null);
  const ready = ui.conn === "open" && app?.agent.phase === "ready";

  // What this session is about: its name, or the first thing you asked in it.
  const first = app?.timeline.find((item) => item.kind === "user");
  const title = app?.session?.sessionName ?? (first?.kind === "user" ? parseViewing(parsePromptNotes(first.text).message).message.trim().split("\n")[0] : "") ?? "";

  return (
    <header className={`header${chrome ? " header-hub" : ""}`}>
      {chrome ? (
        <>
          <button type="button" className="header-button sidebar-toggle" aria-label={chrome.sidebarShown ? "Hide the sidebar" : "Show the sidebar"} aria-pressed={chrome.sidebarShown} title="Show or hide the sidebar (⌘⇧S)" onClick={chrome.onToggleSidebar}>
            ☰
          </button>
          {!chrome.sidebarShown && <span className="brand">π desk</span>}
          {chrome.thread && <span className="project">{chrome.hub.workspaces.find((w) => w.id === chrome.thread?.workspaceId)?.name ?? ""}</span>}
          {chrome.thread && <ThreadTitle thread={chrome.thread} connection={connection} />}
          {ready && chrome.thread && chrome.view !== "library" && <ThreadFolders thread={chrome.thread} dialog={chrome.hub.folderDialog} connection={connection} />}
        </>
      ) : (
        <>
          <span className="brand">π desk</span>
          <span className="project" title={app?.project.noFolder ? "This conversation has no project folder. Add folders as you need them." : app?.project.cwd}>
            {app ? (app.project.noFolder ? "no folder" : shortPath(app.project.cwd)) : ""}
          </span>
          {ready && app && <Folders folders={app.folders} dialog={app.project.folderDialog === true} connection={connection} />}
          {ready && (
            <Dropdown label={title === "" ? "new session" : title} title="Sessions of this project" className="session-button" open={open === "sessions"} onToggle={() => setOpen(open === "sessions" ? null : "sessions")} onClose={() => setOpen(null)}>
              <SessionMenu connection={connection} busy={busy} onDone={() => setOpen(null)} />
            </Dropdown>
          )}
        </>
      )}
      <span className="spacer" />
      {chrome && (
        <span className="segmented view-tabs" role="group" aria-label="View">
          <button type="button" aria-pressed={chrome.view === "conversation"} className={chrome.view === "conversation" ? "current" : ""} onClick={() => chrome.onView("conversation")}>
            Conversation
          </button>
          <button type="button" aria-pressed={chrome.view === "overview"} className={chrome.view === "overview" ? "current" : ""} disabled={!chrome.thread} onClick={() => chrome.onView("overview")}>
            Overview
          </button>
          <button type="button" aria-pressed={chrome.view === "library"} className={chrome.view === "library" ? "current" : ""} onClick={() => chrome.onView("library")}>
            Knowledge base
          </button>
        </span>
      )}
      {usage.text !== "" && (
        <span className={`usage${usage.percent !== null && usage.percent >= 80 ? " usage-high" : ""}`} title={usage.detail}>
          {usage.text}
        </span>
      )}
      {ready && app && (
        <Dropdown
          label={MODE_LABEL[app.permissionSetup.mode]}
          title="When Pi asks before it acts"
          className={`mode mode-${app.permissionSetup.mode}`}
          align="right"
          open={open === "permissions"}
          onToggle={() => setOpen(open === "permissions" ? null : "permissions")}
          onClose={() => setOpen(null)}
        >
          <PermissionMenu setup={app.permissionSetup} connection={connection} />
        </Dropdown>
      )}
      {model && ready && (
        <Dropdown
          label={`${model.name}${app?.session?.thinkingLevel && app.session.thinkingLevel !== "off" ? ` · ${app.session.thinkingLevel}` : ""}`}
          title={`${model.provider}/${model.id} — choose the model and how much it thinks`}
          className="model"
          align="right"
          open={open === "model"}
          onToggle={() => setOpen(open === "model" ? null : "model")}
          onClose={() => setOpen(null)}
        >
          <ModelMenu connection={connection} busy={busy} thinkingLevel={app?.session?.thinkingLevel ?? "off"} onDone={() => setOpen(null)} />
        </Dropdown>
      )}
      <span className={`status status-${status.tone}`}>
        <span className="dot" aria-hidden="true" />
        {status.label}
      </span>
    </header>
  );
}

/** A header button with a panel under it. Closes on Esc and on a click anywhere else. */
function Dropdown(props: { label: string; title: string; className: string; align?: "right"; open: boolean; onToggle: () => void; onClose: () => void; children: ReactNode }) {
  const root = useRef<HTMLSpanElement>(null);
  const { open, onClose } = props;
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (!root.current?.contains(event.target as Node)) onClose();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation(); // Esc closes this panel; it must not also stop a run
      onClose();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open, onClose]);
  return (
    <span className="dropdown" ref={root}>
      <button type="button" className={`header-button ${props.className}`} title={props.title} aria-haspopup="true" aria-expanded={open} onClick={props.onToggle}>
        <span className="header-button-label">{props.label}</span>
        <span aria-hidden="true"> ▾</span>
      </button>
      {open && <div className={`panel${props.align === "right" ? " panel-right" : ""}`}>{props.children}</div>}
    </span>
  );
}

function SessionMenu({ connection, busy, onDone }: { connection: Connection; busy: boolean; onDone: () => void }) {
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    connection.query({ type: "sessions" }).then(setSessions, (err: Error) => setError(err.message));
  }, [connection]);
  const now = Date.now();
  return (
    <>
      <button
        type="button"
        className="panel-row panel-action"
        disabled={busy}
        onClick={() => {
          connection.newSession();
          onDone();
        }}
      >
        + New session
      </button>
      {busy && <p className="panel-note">Pi is working. Stop it to change sessions.</p>}
      {error !== "" && <p className="panel-note panel-error">{error}</p>}
      {sessions === null && error === "" && <p className="panel-note">Listing sessions…</p>}
      {sessions?.length === 0 && <p className="panel-note">No stored sessions for this project yet.</p>}
      <div className="panel-list">
        {sessions?.map((session) => (
          <button
            key={session.path}
            type="button"
            className={`panel-row${session.current ? " current" : ""}`}
            disabled={busy || session.current}
            title={session.current ? "The session you are in" : "Continue this session"}
            onClick={() => {
              connection.switchSession(session.path);
              onDone();
            }}
          >
            <span className="panel-main">{sessionTitle(session)}</span>
            <span className="panel-sub">
              {session.current ? "current · " : ""}
              {session.messageCount} {plural(session.messageCount, "message")} · {relativeTime(session.modified, now)}
            </span>
          </button>
        ))}
      </div>
    </>
  );
}

function ModelMenu({ connection, busy, thinkingLevel, onDone }: { connection: Connection; busy: boolean; thinkingLevel: string; onDone: () => void }) {
  const [answer, setAnswer] = useState<ModelsAnswer | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    connection.query({ type: "models" }).then(setAnswer, (err: Error) => setError(err.message));
  }, [connection]);
  return (
    <>
      {busy && <p className="panel-note">Pi is working. Stop it to change the model.</p>}
      {error !== "" && <p className="panel-note panel-error">{error}</p>}
      {answer === null && error === "" && <p className="panel-note">Listing models…</p>}
      <div className="panel-list">
        {groupModels(answer?.models ?? []).map((group) => (
          <div key={group.provider} role="group" aria-label={group.provider}>
            <p className="panel-heading">{group.provider}</p>
            {group.models.map((model) => (
              <button
                key={model.id}
                type="button"
                className={`panel-row${model.current ? " current" : ""}`}
                disabled={busy || model.current}
                onClick={() => {
                  connection.setModel(model.provider, model.id);
                  onDone();
                }}
              >
                <span className="panel-main">
                  {model.name}
                  {model.current ? <span className="panel-sub"> · current</span> : null}
                </span>
              </button>
            ))}
          </div>
        ))}
      </div>
      {answer && answer.thinkingLevels.length > 1 && (
        <div className="panel-levels" role="group" aria-label="Thinking level">
          <span className="panel-sub">Thinking</span>
          {answer.thinkingLevels.map((level) => (
            <button
              key={level}
              type="button"
              className={`level${level === thinkingLevel ? " current" : ""}`}
              aria-pressed={level === thinkingLevel}
              disabled={busy || level === thinkingLevel}
              onClick={() => {
                connection.setThinking(level);
                onDone();
              }}
            >
              {level}
            </button>
          ))}
        </div>
      )}
    </>
  );
}

const MODE_LABEL: Record<PermissionMode, string> = { ask: "ask every time", "auto-local": "auto-approve local" };

const MODES: ReadonlyArray<{ mode: PermissionMode; name: string; what: string }> = [
  { mode: "ask", name: "Ask every time", what: "Every file change and every command waits for your answer." },
  {
    mode: "auto-local",
    name: "Auto-approve local",
    what: "File changes and commands run without asking. Commands run with the internet off; one that needs the internet waits for your answer.",
  },
];

/**
 * How this project asks, and what was saved. The mode can be changed while Pi
 * is working: the gate reads it before every tool call.
 */
function PermissionMenu({ setup, connection }: { setup: PermissionSetup; connection: Connection }) {
  const saved: Array<{ scope: RuleScope; rule: string }> = [
    ...setup.projectRules.map((rule) => ({ scope: "project" as const, rule })),
    ...setup.globalRules.map((rule) => ({ scope: "all" as const, rule })),
  ];
  return (
    <>
      <p className="panel-heading">This project</p>
      {MODES.map(({ mode, name, what }) => (
        <button
          key={mode}
          type="button"
          className={`panel-row panel-wrap${setup.mode === mode ? " current" : ""}`}
          aria-pressed={setup.mode === mode}
          disabled={setup.mode === mode || (mode === "auto-local" && !setup.autoAvailable)}
          onClick={() => connection.setPermissionMode(mode)}
        >
          <span className="panel-main">
            {name}
            {setup.mode === mode ? <span className="panel-sub"> · current</span> : null}
          </span>
          <span className="panel-sub">{what}</span>
        </button>
      ))}
      {!setup.autoAvailable && <p className="panel-note">Auto-approve local needs macOS's sandbox, which is not available here.</p>}
      {setup.autoAvailable && setup.defaultMode !== setup.mode && (
        <button type="button" className="panel-row panel-default" onClick={() => connection.setPermissionMode(setup.mode, true)}>
          Start new projects with "{MODE_LABEL[setup.mode]}" too
        </button>
      )}
      <p className="panel-heading">Reading</p>
      <button
        type="button"
        className={`panel-row panel-wrap${setup.readAnywhere ? " current" : ""}`}
        role="switch"
        aria-checked={setup.readAnywhere === true}
        onClick={() => void connection.call({ kind: "set_read_anywhere", on: setup.readAnywhere !== true }).catch(() => undefined)}
      >
        <span className="panel-main">
          Read anywhere on this Mac
          <span className="panel-sub"> · {setup.readAnywhere ? "on" : "off"}</span>
        </span>
        <span className="panel-sub">
          {setup.readAnywhere
            ? "Pi may read files outside this thread's folders without asking, in every thread. Places that hold keys and logins stay closed. It may change files only in the thread's folders."
            : "Pi reads only in this thread's folders. Switch on to let it read any file on this Mac, except places that hold keys and logins."}
        </span>
      </button>
      <p className="panel-heading">Always allowed to use the internet</p>
      {saved.length === 0 && <p className="panel-note">Nothing saved. Answer "Always allow" when Pi asks about an internet command.</p>}
      <div className="panel-list">
        {saved.map(({ scope, rule }) => (
          <div key={`${scope}:${rule}`} className="rule-row">
            <code className="rule-text" title={describeRule(rule)}>
              {describeRule(rule)}
            </code>
            <span className="panel-sub">{scope === "project" ? "this project" : "all projects"}</span>
            <button type="button" className="folder-remove" aria-label={`Stop always allowing ${describeRule(rule)}`} title="Stop always allowing this" onClick={() => connection.removePermissionRule(scope, rule)}>
              ×
            </button>
          </div>
        ))}
      </div>
    </>
  );
}

function statusOf(ui: UiState): { tone: "ok" | "busy" | "bad" | "muted"; label: string } {
  if (ui.conn !== "open") return { tone: "bad", label: ui.conn === "connecting" ? "connecting" : "disconnected" };
  const app = ui.app;
  if (!app) return { tone: "muted", label: "loading" };
  switch (app.agent.phase) {
    case "starting":
      return { tone: "muted", label: "starting agent" };
    case "crashed":
      return { tone: "bad", label: "agent crashed" };
    case "stopped":
      return { tone: "muted", label: "agent stopped" };
    case "ready":
      break;
  }
  if (app.permissions.length > 0) return { tone: "busy", label: "needs your answer" };
  switch (app.run.phase) {
    case "idle":
      return { tone: "ok", label: "ready" };
    case "running":
      return { tone: "busy", label: "working" };
    case "retrying":
      return { tone: "busy", label: `retrying ${app.run.attempt}/${app.run.maxAttempts}` };
    case "compacting":
      return { tone: "busy", label: "compacting" };
  }
}

function shortPath(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts.length <= 2 ? path : `…/${parts.slice(-2).join("/")}`;
}
