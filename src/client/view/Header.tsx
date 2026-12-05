import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { folderName, parseFolderNote } from "../../shared/folders.ts";
import type { ModelsAnswer, SessionSummary } from "../../shared/queries.ts";
import { parseViewing } from "../../shared/viewing.ts";
import type { Connection } from "../net/connection.ts";
import type { UiState } from "../state/ui-reducer.ts";
import { groupModels, relativeTime, sessionTitle, usageSummary } from "../view-model/header.ts";
import { plural } from "../view-model/tool-card.ts";

type Open = "sessions" | "model" | null;

/**
 * The folders added to this conversation, and the way to add one. In the Mac
 * app the button opens the Mac's folder dialog. In a browser there is no such
 * dialog to ask, so the button turns into a box for the folder's path.
 */
function Folders({ folders, dialog, connection }: { folders: string[]; dialog: boolean; connection: Connection }) {
  const [typing, setTyping] = useState(false);
  const [path, setPath] = useState("");
  const close = () => {
    setTyping(false);
    setPath("");
  };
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
      {typing ? (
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
      ) : (
        <button type="button" className="folder-add" title="Let Pi work in another folder too. Folders can be added and removed at any time." onClick={() => (dialog ? connection.chooseFolder() : setTyping(true))}>
          + folder
        </button>
      )}
    </span>
  );
}

export function Header({ ui, connection, busy }: { ui: UiState; connection: Connection; busy: boolean }) {
  const app = ui.app;
  const status = statusOf(ui);
  const model = app?.session?.model;
  const usage = usageSummary(app?.usage ?? null);
  const [open, setOpen] = useState<Open>(null);
  const ready = ui.conn === "open" && app?.agent.phase === "ready";

  // What this session is about: its name, or the first thing you asked in it.
  const first = app?.timeline.find((item) => item.kind === "user");
  const title = app?.session?.sessionName ?? (first?.kind === "user" ? parseViewing(parseFolderNote(first.text).message).message.trim().split("\n")[0] : "") ?? "";

  return (
    <header className="header">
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
      <span className="spacer" />
      {usage.text !== "" && (
        <span className={`usage${usage.percent !== null && usage.percent >= 80 ? " usage-high" : ""}`} title={usage.detail}>
          {usage.text}
        </span>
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
