import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { folderName, parsePromptNotes } from "../../shared/folders.ts";
import type { HubState, ThreadInfo } from "../../shared/hub.ts";
import type { PermissionMode } from "../../shared/permission-wire.ts";
import type { PermissionSetup } from "../../shared/state/app-state.ts";
import type { ModelChoice, ModelsAnswer, SessionSummary } from "../../shared/queries.ts";
import { parseViewing } from "../../shared/viewing.ts";
import type { Connection } from "../net/connection.ts";
import type { UiState } from "../state/ui-reducer.ts";
import { defaultOutsidePinned, modelRef, pinnedModels, relativeTime, searchModels, sessionTitle, usageSummary } from "../view-model/header.ts";
import { folderLabel, tildePath } from "../view-model/hub.ts";
import { plural } from "../view-model/tool-card.ts";

type Open = "project" | "mode" | "model" | null;

/**
 * The folders of a conversation that is not in a hub: Pi's working folder,
 * the ones added to it, and the way to add one. In the Mac app the button
 * opens the Mac's folder dialog. In a browser there is no such dialog to ask,
 * so the button turns into a box for the folder's path.
 */
function Folders({ project, folders, dialog, connection }: { project: string | null; folders: string[]; dialog: boolean; connection: Connection }) {
  return (
    <>
      <p className="panel-heading">Folders</p>
      {project !== null && (
        <div className="folder-row" title={`${project}\nPi's working folder`}>
          <span className="folder-row-name">{folderName(project)}</span>
          <span className="panel-sub folder-row-path">{tildePath(project)}</span>
        </div>
      )}
      {folders.map((folder) => (
        <div key={folder} className="folder-row" title={folder}>
          <span className="folder-row-name">{folderName(folder)}</span>
          <span className="panel-sub folder-row-path">{tildePath(folder)}</span>
          <button type="button" className="folder-remove" aria-label={`Remove ${folder} from this conversation`} title="Remove from this conversation" onClick={() => connection.removeFolder(folder)}>
            ×
          </button>
        </div>
      ))}
      <div className="folder-row">
        <AddFolder dialog={dialog} connection={connection} />
      </div>
    </>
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
 * The folders of a thread, listed in the project's panel. Pi reads and
 * changes files in all of them without asking, so nothing is said about that.
 * The exception is said: an added folder can be made "read only" at any time,
 * also while Pi is working, and the project's notes in the knowledge base
 * always are.
 */
function ThreadFolders({ thread, linked, dialog, connection }: { thread: ThreadInfo; linked: readonly string[]; dialog: boolean; connection: Connection }) {
  return (
    <>
      <p className="panel-heading">Folders</p>
      {thread.folders.map((folder) => {
        const label = folderLabel(folder);
        const where = `${tildePath(folder.path)}${folder.worktree ? `\nA worktree of ${tildePath(folder.worktree.repo)}` : ""}`;
        const what = folder.role === "primary" ? "\nPi's working folder" : folder.role === "notes" ? "\nThe project's notes in the knowledge base. Pi may read them." : folder.role === "work" ? "\nThis thread's place in the knowledge base. Pi saves artifacts here." : "";
        const readOnly = folder.access === "read";
        return (
          <div key={folder.path} className="folder-row" title={`${where}${what}`}>
            <span className="folder-row-name">
              {label}
              {folder.worktree && <span className="folder-branch">{folder.worktree.branch}</span>}
            </span>
            <span className="panel-sub folder-row-path">{folder.role === "primary" ? "working folder" : folder.role === "extra" && linked.includes(folder.path) ? "from the project" : tildePath(folder.path)}</span>
            {folder.role === "notes" && <span className="folder-access on">read only</span>}
            {folder.role === "extra" && (
              <>
                <button
                  type="button"
                  role="switch"
                  aria-checked={readOnly}
                  className={`folder-access folder-access-button${readOnly ? " on" : ""}`}
                  aria-label={`${label}: read only`}
                  title={readOnly ? "Pi may only read here. Click to let it change files." : "Pi may change files here. Click to make it read only."}
                  onClick={() => void connection.call({ kind: "set_folder_access", path: folder.path, access: readOnly ? "write" : "read" }).catch(() => undefined)}
                >
                  read only
                </button>
                <button type="button" className="folder-remove" aria-label={`Remove ${label} from this thread`} title="Remove from this thread" onClick={() => connection.removeFolder(folder.path)}>
                  ×
                </button>
              </>
            )}
          </div>
        );
      })}
      <div className="folder-row">
        <AddFolder dialog={dialog} connection={connection} />
      </div>
      <p className="panel-note">Folders linked to the project are added to all of its threads. Pi asks before it works anywhere else.</p>
    </>
  );
}

/**
 * The folders Pi works in, as chips under the message box: always in sight, so
 * what Pi may change is never a guess. A filled dot: Pi may change files there;
 * a half one: it may only read. The knowledge base folders are the thread's
 * memory and are listed in the panel, not here. Clicking a chip opens the panel.
 */
function FolderChips({ folders }: { folders: ReadonlyArray<{ path: string; label: string; readOnly: boolean; branch?: string | undefined }> }) {
  if (folders.length === 0) return <span className="folder-chip folder-chip-none">no folder</span>;
  return (
    <>
      {folders.map((folder) => (
        <span key={folder.path} className="folder-chip" aria-label={`${folder.label}${folder.readOnly ? ", read only" : ""}`} title={`${folder.path}\n${folder.readOnly ? "Pi may only read here" : "Pi may change files here"}`}>
          <span className={`folder-dot${folder.readOnly ? " read" : ""}`} aria-hidden="true" />
          <span className="folder-chip-name">{folder.label}</span>
          {folder.branch !== undefined && <span className="folder-branch">{folder.branch}</span>}
        </span>
      ))}
    </>
  );
}

/** The thread's title. Click it to rename the thread. */
function ThreadTitle({ thread, connection }: { thread: ThreadInfo; connection: Connection }) {
  const [editing, setEditing] = useState<string | null>(null);
  if (editing === null) {
    return (
      <button type="button" className="header-button thread-title" title={`${thread.intent?.text ? `${thread.intent.text}\n` : ""}Click to rename this thread`} onClick={() => setEditing(thread.title)}>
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

/** The open thread's conversation, its knowledge base, or the library: what every thread saved. */
export type HubView = "conversation" | "everything";

/** What the header shows when the server has workspaces and threads. */
export interface HeaderChrome {
  hub: HubState;
  thread: ThreadInfo | null;
  view: HubView;
  onView: (view: HubView) => void;
  contextShown: boolean;
  onToggleContext: () => void;
  sidebarShown: boolean;
  onToggleSidebar: () => void;
}

/**
 * The bar at the top: what you are working on, and what Pi is doing when it
 * is not simply ready. The settings of a conversation are under the message
 * box: see ComposerSettings.
 */
export function Header({ ui, connection, busy, chrome, artifacts }: { ui: UiState; connection: Connection; busy: boolean; chrome?: HeaderChrome | undefined; artifacts?: { open: boolean; count: number; fresh: number; asks: boolean; onToggle: () => void } | undefined }) {
  const app = ui.app;
  const status = statusOf(ui);
  const [open, setOpen] = useState(false);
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
          {chrome.view === "everything" ? (
            <span className="header-button thread-title library-title">Library</span>
          ) : (
            chrome.thread && <ThreadTitle thread={chrome.thread} connection={connection} />
          )}
        </>
      ) : (
        ready && (
          <Dropdown label={title === "" ? "new session" : title} title="Sessions of this project" className="session-button" open={open} onToggle={() => setOpen(!open)} onClose={() => setOpen(false)}>
            <SessionMenu connection={connection} busy={busy} onDone={() => setOpen(false)} />
          </Dropdown>
        )
      )}
      <span className="spacer" />
      {status.tone !== "ok" && (
        <span className={`status status-${status.tone}`} role="status">
          <span className="dot" aria-hidden="true" />
          {status.label}
        </span>
      )}
      {artifacts && (
        <button
          type="button"
          className="header-button devtools-toggle"
          aria-pressed={artifacts.open}
          aria-label={artifacts.open ? "Hide artifacts" : "Show artifacts"}
          title={`${artifacts.open ? "Hide" : "Show"} artifacts (⌘J) · ${artifacts.count} saved${artifacts.fresh > 0 ? ` · ${artifacts.fresh} new` : ""}${artifacts.asks ? " · this thread's goal has a choice for you" : ""}`}
          onClick={artifacts.onToggle}
        >
          <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" aria-hidden="true">
            <path d="m8 1.5 6 3.25v6.5L8 14.5l-6-3.25v-6.5Z M2 4.75 8 8l6-3.25 M8 8v6.5" />
          </svg>
          {!artifacts.open && (artifacts.fresh > 0 || artifacts.asks) && <span className="header-dot" aria-hidden="true" />}
        </button>
      )}
      {/* The conversation is the thread's view; Dev Tools (its context, memory
          and artifacts) opens from the right end. The library belongs to no thread. */}
      {chrome && chrome.view !== "everything" && (
        <button
          type="button"
          className="header-button devtools-toggle"
          aria-pressed={chrome.contextShown}
          aria-label={chrome.contextShown ? "Close Dev Tools" : "Open Dev Tools"}
          title={chrome.contextShown ? "Hide Dev Tools (⌘B)" : "Show Dev Tools: what the thread cost, its tokens, context, folders and agent instructions (⌘B)"}
          onClick={chrome.onToggleContext}
        >
          {chrome.contextShown && <span className="devtools-label">Dev Tools</span>}
          <svg className="devtools-icon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
            <circle cx="3" cy="4" r="1.3" />
            <circle cx="3" cy="8" r="1.3" />
            <circle cx="3" cy="12" r="1.3" />
            <rect x="6" y="3.25" width="8" height="1.5" rx="0.75" />
            <rect x="6" y="7.25" width="8" height="1.5" rx="0.75" />
            <rect x="6" y="11.25" width="8" height="1.5" rx="0.75" />
          </svg>
        </button>
      )}
    </header>
  );
}

/** From this much of the context window on, the row under the message box says how full it is. */
const USAGE_SHOWN_FROM = 80;

/**
 * The settings of a conversation, in one quiet line under the message box:
 * the project on the left, the model on the right. Each opens a panel. The
 * project's name is a label for the folder Pi works in, and its panel says
 * only what Pi may read. A conversation with no working folder has nothing to
 * label, so its panel also lists the folders added to it and the way to add
 * one. Beside the folders, two chips say when Pi asks before a command and
 * whether commands run without your logins: always in sight, like where Pi
 * may work. The model's panel has the models and how much it thinks. How
 * full the context is shows only when it is nearly full.
 */
export function ComposerSettings({ ui, connection, busy, chrome }: { ui: UiState; connection: Connection; busy: boolean; chrome?: HeaderChrome | undefined }) {
  const app = ui.app;
  const [open, setOpen] = useState<Open>(null);
  if (ui.conn !== "open" || !app || app.agent.phase !== "ready") return null;
  const model = app.session?.model;
  const usage = usageSummary(app.usage ?? null);
  const thinking = app.session?.thinkingLevel;
  const thread = chrome?.thread ?? null;
  const shown = chrome === undefined || thread !== null;
  const dialog = thread ? chrome?.hub.folderDialog === true : app.project.folderDialog === true;
  const linked = thread ? (chrome?.hub.workspaces.find((workspace) => workspace.id === thread.workspaceId)?.folders ?? []) : [];
  const chips = thread
    ? thread.folders.filter((folder) => folder.role === "primary" || folder.role === "extra").map((folder) => ({ path: folder.path, label: folderLabel(folder), readOnly: folder.access === "read", branch: folder.worktree?.branch }))
    : [...(app.project.noFolder ? [] : [app.project.cwd]), ...app.folders].map((path) => ({ path, label: folderName(path), readOnly: false }));
  return (
    <div className="composer-settings">
      {shown && (
        <span className="folders">
          <Dropdown label="" content={<FolderChips folders={chips} />} title="The folders Pi works in. Click to change them, or what Pi may read." className="project" plain up open={open === "project"} onToggle={() => setOpen(open === "project" ? null : "project")} onClose={() => setOpen(null)}>
            {thread ? (
              <ThreadFolders thread={thread} linked={linked} dialog={dialog} connection={connection} />
            ) : (
              <Folders project={app.project.noFolder ? null : app.project.cwd} folders={app.folders} dialog={dialog} connection={connection} />
            )}
            <ReadAnywhere setup={app.permissionSetup} connection={connection} />
          </Dropdown>
          <AddFolder dialog={dialog} connection={connection} />
        </span>
      )}
      <PermissionChips setup={app.permissionSetup} connection={connection} open={open === "mode"} onToggle={() => setOpen(open === "mode" ? null : "mode")} onClose={() => setOpen(null)} />
      <span className="spacer" />
      {usage.percent !== null && usage.percent >= USAGE_SHOWN_FROM && (
        <span className="usage usage-high" title={usage.detail}>
          {Math.round(usage.percent)}% full
        </span>
      )}
      {model && (
        <Dropdown
          label={model.name}
          title={`${model.provider}/${model.id} — choose the model and how much it thinks`}
          className="model"
          plain
          align="right"
          up
          open={open === "model"}
          onToggle={() => setOpen(open === "model" ? null : "model")}
          onClose={() => setOpen(null)}
        >
          <ModelMenu connection={connection} busy={busy} thinkingLevel={thinking ?? "off"} onDone={() => setOpen(null)} />
          {usage.text !== "" && (
            <p className="panel-note panel-usage" title={usage.detail}>
              {usage.text}
            </p>
          )}
        </Dropdown>
      )}
    </div>
  );
}

/** A button with a panel under it, or over it with `up`. `plain` leaves the ▾ off. Closes on Esc and on a click anywhere else. */
function Dropdown(props: { label: string; content?: ReactNode; title: string; className: string; align?: "right"; up?: boolean; plain?: boolean; open: boolean; onToggle: () => void; onClose: () => void; children: ReactNode }) {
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
        {props.content ?? <span className="header-button-label">{props.label}</span>}
        {!props.plain && <span aria-hidden="true"> ▾</span>}
      </button>
      {open && <div className={`panel${props.align === "right" ? " panel-right" : ""}${props.up ? " panel-up" : ""}`}>{props.children}</div>}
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
  const [query, setQuery] = useState("");
  // The model new threads start on: Pi Desk's setting, not this thread's. Null until read, or where the server keeps none.
  const [standard, setStandard] = useState<DefaultModel | null>(null);
  const readDefault = () => void connection.query({ type: "default_model" }).then(setStandard, () => setStandard(null));
  useEffect(() => {
    connection.query({ type: "models" }).then(setAnswer, (err: Error) => setError(err.message));
    readDefault();
  }, [connection]);
  return (
    <ModelMenuView
      answer={answer}
      error={error}
      standard={standard}
      busy={busy}
      thinkingLevel={thinkingLevel}
      query={query}
      onQuery={setQuery}
      onChoose={(model) => {
        connection.setModel(model.provider, model.id);
        onDone();
      }}
      // Setting the default changes no running thread, so it is allowed while Pi works. The menu stays open to show it.
      onDefault={(model) => {
        setError("");
        connection.call({ kind: "set_default_model", model }).then(readDefault, (err: Error) => setError(err.message));
      }}
      onThinking={(level) => {
        connection.setThinking(level);
        onDone();
      }}
    />
  );
}

/** The model new threads start on (`provider/id`, null: Pi's own default), and whether `PI_DESK_DEFAULT_MODEL` sets it. */
export interface DefaultModel {
  model: string | null;
  fromEnv: boolean;
}

export interface ModelMenuViewProps {
  answer: ModelsAnswer | null;
  error: string;
  /** Null: not known (yet), and the menu offers no "make default". */
  standard: DefaultModel | null;
  busy: boolean;
  thinkingLevel: string;
  query: string;
  onQuery: (query: string) => void;
  /** This thread's model. */
  onChoose: (model: ModelChoice) => void;
  /** Every new thread's model; null goes back to Pi's own default. */
  onDefault: (model: string | null) => void;
  onThinking: (level: string) => void;
}

/**
 * The model menu: click a model and this thread uses it; its "make default"
 * tag (on hover, in the short list and in search results alike) makes it the
 * model every new thread starts on. The default's tag stays in sight, and
 * clicking it goes back to Pi's own default.
 */
export function ModelMenuView({ answer, error, standard, busy, thinkingLevel, query, onQuery, onChoose, onDefault, onThinking }: ModelMenuViewProps) {
  const models = answer?.models ?? [];
  const found = searchModels(models, query);
  const chosen = standard?.model ?? null;
  const extra = defaultOutsidePinned(models, chosen);
  const choose = (model: ModelChoice | undefined) => {
    if (model === undefined || busy || model.current) return;
    onChoose(model);
  };
  const setDefault = onDefault;
  const row = (model: ModelChoice) => {
    const ref = modelRef(model);
    const isDefault = ref === chosen;
    return (
      <div key={ref} className={`panel-pair${isDefault ? " is-default" : ""}`}>
        <button type="button" className={`panel-row${model.current ? " current" : ""}`} disabled={busy || model.current} onClick={() => choose(model)}>
          <span className="panel-main">
            {model.name}
            {model.current ? <span className="panel-sub"> · this thread</span> : null}
          </span>
        </button>
        {standard !== null &&
          (isDefault ? (
            <button
              type="button"
              className="default-tag on"
              disabled={standard.fromEnv}
              title={standard.fromEnv ? "PI_DESK_DEFAULT_MODEL sets the default. Unset it to change it here." : "New threads start on this model. Click to go back to Pi's own default."}
              onClick={() => setDefault(null)}
            >
              default
            </button>
          ) : (
            !standard.fromEnv && (
              <button type="button" className="default-tag" title={`Start every new thread on ${model.name}. This thread keeps its model.`} onClick={() => setDefault(ref)}>
                make default
              </button>
            )
          ))}
      </div>
    );
  };
  return (
    <>
      {busy && <p className="panel-note">Pi is working. Stop it to change the model.</p>}
      {error !== "" && <p className="panel-note panel-error">{error}</p>}
      {answer === null && error === "" && <p className="panel-note">Listing models…</p>}
      {answer !== null && (
        <input
          autoFocus
          className="panel-search"
          value={query}
          placeholder={`Search all ${models.length} models…`}
          aria-label="Search models"
          onChange={(event) => onQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter") return;
            event.preventDefault();
            choose(found[0]?.models[0]);
          }}
        />
      )}
      <div className="panel-list">
        {query.trim() === "" && extra !== null && (
          <div role="group" aria-label="Default">
            <p className="panel-heading">Default for new threads</p>
            {row(extra)}
          </div>
        )}
        {query.trim() === "" ? (
          pinnedModels(models).map(({ label, models: family }) => (
            <div key={label} role="group" aria-label={label || "Auto"}>
              {label !== "" && <p className="panel-heading">{label}</p>}
              {family.map((model) => row(model))}
            </div>
          ))
        ) : (
          <>
            {found.length === 0 && answer !== null && <p className="panel-note">No model matches “{query.trim()}”.</p>}
            {found.map((group) => (
              <div key={group.provider} role="group" aria-label={group.provider}>
                <p className="panel-heading">{group.provider}</p>
                {group.models.map((model) => row(model))}
              </div>
            ))}
          </>
        )}
      </div>
      {standard !== null && answer !== null && (
        <p className="panel-note panel-foot">
          {standard.fromEnv
            ? `New threads start on ${chosen} (set by PI_DESK_DEFAULT_MODEL).`
            : chosen !== null && !models.some((m) => modelRef(m) === chosen)
              ? `New threads start on ${chosen}, which Pi does not list. Click a model: this thread. “make default”: every new thread.`
              : "Click a model: this thread. “make default”: every new thread."}
        </p>
      )}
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
              onClick={() => onThinking(level)}
            >
              {level}
            </button>
          ))}
        </div>
      )}
    </>
  );
}

const MODES: ReadonlyArray<{ mode: PermissionMode; chip: string; name: string; what: string }> = [
  { mode: "ask", chip: "ask", name: "Ask", what: "Each command waits for your answer." },
  { mode: "auto", chip: "auto", name: "Auto", what: "A command that fits what you asked for runs. The rest wait for you." },
  { mode: "all", chip: "approve all", name: "Approve all", what: "No command waits for you." },
];

/**
 * When Pi asks before a command, and whether commands run without your
 * logins: two chips beside the folders, for this thread. Reading and changing
 * files in the thread's folders is never asked about, so both are about
 * commands. They can be changed while Pi is working: the gate reads them
 * before every tool call.
 */
function PermissionChips({ setup, connection, open, onToggle, onClose }: { setup: PermissionSetup; connection: Connection; open: boolean; onToggle: () => void; onClose: () => void }) {
  const current = MODES.find(({ mode }) => mode === setup.mode) ?? (MODES[0] as (typeof MODES)[number]);
  const noJudge = setup.judge === undefined;
  return (
    <span className="permission-chips">
      <Dropdown
        label=""
        content={
          <span className={`folder-chip mode-chip${setup.mode === "all" ? " mode-all" : ""}`}>
            <span className="folder-chip-name">{current.chip}</span>
            <span className="mode-caret" aria-hidden="true">
              ▾
            </span>
          </span>
        }
        title={`Pi asks before a command: ${current.name}. ${current.what} Click to change it for this thread.`}
        className="mode"
        plain
        up
        open={open}
        onToggle={onToggle}
        onClose={onClose}
      >
        <div className="panel-section" role="group" aria-label="Pi asks before a command">
          <p className="panel-heading">Pi asks before a command</p>
          {MODES.map(({ mode, name, what }) => {
            const unavailable = mode === "auto" && noJudge;
            return (
              <button
                key={mode}
                type="button"
                className={`panel-row panel-wrap${setup.mode === mode ? " current" : ""}`}
                aria-pressed={setup.mode === mode}
                disabled={setup.mode === mode || unavailable}
                onClick={() => {
                  connection.setPermissionMode(mode);
                  onClose();
                }}
              >
                <span className="panel-main">
                  {name}
                  {setup.mode === mode ? <span className="panel-sub"> · current</span> : null}
                </span>
                <span className="panel-sub">{unavailable ? "Needs a decision model, and Pi can reach none. See the README." : mode === "auto" && setup.judge !== undefined ? `${what} Asks ${setup.judge}.` : what}</span>
              </button>
            );
          })}
        </div>
      </Dropdown>
      <button
        type="button"
        role="switch"
        aria-checked={setup.readOnly}
        aria-label="Ghost mode"
        className={`folder-chip mode-chip net-chip${setup.readOnly ? "" : " mode-off"}`}
        disabled={!setup.readOnlyAvailable}
        title={
          !setup.readOnlyAvailable
            ? "Ghost mode needs macOS's sandbox, which is not available here. Commands run with your logins."
            : setup.readOnly
              ? "Browses without your logins"
              : "Off: commands run with your logins. Click to switch it on for this thread."
        }
        onClick={() => connection.setReadOnlyInternet(!setup.readOnly)}
      >
        <svg className="ghost-icon" viewBox="0 0 16 16" width="18" height="18" aria-hidden="true">
          <path
            fill="currentColor"
            fillRule="evenodd"
            d="M2.6 14.4V7a5.4 5.4 0 0 1 10.8 0v7.4l-1.95-1.4-1.75 1.4L8 13l-1.7 1.4L4.55 13ZM6.2 6.1a0.95 0.95 0 1 0 0 1.9a0.95 0.95 0 0 0 0-1.9Zm3.6 0a0.95 0.95 0 1 0 0 1.9a0.95 0.95 0 0 0 0-1.9Z"
          />
          {!setup.readOnly && (
            <>
              <path className="ghost-slash-gap" d="M2 2l12 12" fill="none" strokeWidth="3.4" strokeLinecap="round" />
              <path d="M2 2l12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </>
          )}
        </svg>
      </button>
    </span>
  );
}

/** "Read anywhere": whether the reading tools may leave the thread's folders. It is what the project's panel shows. */
function ReadAnywhere({ setup, connection }: { setup: PermissionSetup; connection: Connection }) {
  return (
    <div className="panel-section">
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
          {setup.readAnywhere ? "Pi may read files outside its folders, in every thread. Places that hold keys and logins stay closed." : "Pi reads only in its folders."}
        </span>
      </button>
    </div>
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
