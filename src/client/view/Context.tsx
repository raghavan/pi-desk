import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ArtifactInfo, ContextPart, HubState, MemoryFile, MemoryPlaces, OverviewAnswer, OverviewFolder, ThreadInfo } from "../../shared/hub.ts";
import type { AppState } from "../../shared/state/app-state.ts";
import type { Connection } from "../net/connection.ts";
import { conversationSplit, filesRead, toolResults } from "../view-model/context.ts";
import type { ContextEntry } from "../view-model/context.ts";
import { formatTokens } from "../view-model/header.ts";
import { tildePath } from "../view-model/hub.ts";
import { ArtifactsByContent } from "./Artifacts.tsx";
import { Markdown } from "./Markdown.tsx";
import { FileLink, LinkedText } from "./FileLink.tsx";
import { openInReader } from "../view-model/file-links.ts";
import { MemoryPicker, memoryChoice } from "./MemoryPicker.tsx";
import { OutcomeDetail, OutcomeSummary, useOutcome } from "./Outcome.tsx";
import type { MemoryValue } from "./MemoryPicker.tsx";

const PART_TONE: Record<string, string> = { "System and tools": "muted", "Memory files": "warn", Conversation: "accent", "Files read": "text", "Other tool results": "user" };
const PART_ABOUT: Record<string, string> = {
  "System and tools": "Pi's own instructions, the definitions of its tools, and anything else Pi Desk cannot see.",
  "Memory files": "The AGENTS.md and CLAUDE.md files Pi reads by itself when it starts.",
  Conversation: "What you wrote, what Pi wrote, and the arguments of the tool calls it made.",
  "Files read": "What the read tool returned.",
  "Other tool results": "What every other tool returned: commands, searches, edits.",
};
/** How many lines of a long list are shown before "Show all". */
const SHORT_LIST = 12;

/** What is shown beside the list: nothing until something is chosen, then the context as a whole, one part of it, a memory file, or a folder. */
type Selection = { kind: "outcome" } | { kind: "context" } | { kind: "part"; label: string } | { kind: "memory"; path: string } | { kind: "folder"; path: string };
const same = (a: Selection | null, b: Selection): boolean => a !== null && a.kind === b.kind && ("label" in a ? a.label === (b as typeof a).label : "path" in a ? a.path === (b as typeof a).path : true);

export interface ContextProps {
  /** Dock rows open their details in a centered pane, not inside the narrow column. */
  overlayDetails?: boolean;
  hub: HubState;
  thread: ThreadInfo;
  connection: Connection;
  /** The conversation of the thread shown: the figures' details are worked out from it. Null until the server sent it. */
  app: AppState | null;
  /** Changes when the view should be read again: a run ended, a snapshot was saved. */
  refreshKey: string;
  onOpenArtifact: (artifact: ArtifactInfo) => void;
  /** Can Pi be asked something now (it is ready and idle)? The outcome panel's run buttons wait for it. */
  canAsk?: boolean;
}

/**
 * What Pi is working from in the thread you are in. On the left, the list:
 * how full its context is and with what, the memory files, the folders in
 * play. The list is all there is to begin with: it already says the figures,
 * so nothing is opened beside it until you choose a line. Then, beside it,
 * whatever you chose, opened (choose it again to close it): a memory file as
 * its text, a part of the context as what it is made of (the longest messages,
 * the files read, the tools' results), a folder as where it is, what Pi may do
 * there and what it holds.
 *
 * What the thread has saved is not here: that is the artifacts panel, beside
 * the conversation.
 */
export function Context({ hub, thread, connection, app, refreshKey, onOpenArtifact, overlayDetails = false, canAsk = false }: ContextProps) {
  const outcome = useOutcome(connection, thread.id, refreshKey);
  const [overview, setOverview] = useState<OverviewAnswer | null>(null);
  const [error, setError] = useState("");
  const [selection, setSelection] = useState<Selection | null>(null);
  const threadId = thread.id;

  const load = useCallback(() => {
    connection.query({ type: "overview" }).then(
      (answer) => {
        setOverview(answer);
        setError("");
      },
      (err: Error) => setError(err.message),
    );
  }, [connection, threadId]);
  useEffect(() => {
    setOverview(null);
    setSelection(null); // another thread: its files and folders are other ones
  }, [threadId]);
  useEffect(load, [load, refreshKey]);

  const context = overview?.context;
  const parts = overview?.parts ?? [];
  const shown = parts.reduce((sum, part) => sum + part.tokens, 0);
  const scale = Math.max(context?.window ?? 0, shown, 1);
  const loaded = overview?.memory.filter((file) => file.how === "loaded") ?? [];
  const available = overview?.memory.filter((file) => file.how === "available") ?? [];
  const usedText = context?.used != null && context.window !== null ? `${formatTokens(context.used)} of ${formatTokens(context.window)}${context.percent !== null ? ` · ${Math.round(context.percent)}%` : ""}` : overview ? "Pi has not said yet" : "…";

  const pick = (next: Selection) => ({
    "aria-current": same(selection, next) ? (true as const) : undefined,
    onClick: () => setSelection(same(selection, next) ? null : next),
  });
  const memoryRow = (file: MemoryFile) => (
    <button key={file.path} type="button" className="ctx-row" title={tildePath(file.path)} {...pick({ kind: "memory", path: file.path })}>
      <span className="ctx-row-name">
        {file.name} <span className="panel-sub">· {file.from}</span>
      </span>
      <span className="panel-sub">{formatTokens(file.tokens)}</span>
    </button>
  );

  // What is chosen may be gone when the thread is read again (a file removed, a folder taken away): then nothing is shown.
  const part = selection?.kind === "part" ? parts.find((entry) => entry.label === selection.label) : undefined;
  const file = selection?.kind === "memory" ? overview?.memory.find((entry) => entry.path === selection.path) : undefined;
  const folder = selection?.kind === "folder" ? overview?.folders.find((entry) => entry.path === selection.path) : undefined;

  return (
    <div className="ctx">
      <aside className="ctx-side" aria-label="Context, memory and folders">
        <div className="card">
          <button type="button" className="ctx-head" {...pick({ kind: "outcome" })}>
            <h2>Outcome</h2>
            <OutcomeSummary answer={outcome.answer} />
          </button>
          <p className="card-note">What done means here, what each run cost, lessons and evaluations</p>
        </div>
        <div className="card">
          <button type="button" className="ctx-head" {...pick({ kind: "context" })}>
            <h2>Context used</h2>
            <span className="panel-sub">{usedText}</span>
          </button>
          <div className="context-bar" role="img" aria-label={overview ? `Context: ${parts.map((entry) => `${formatTokens(entry.tokens)} ${entry.label.toLowerCase()}`).join(", ")}` : "Context"}>
            {parts.map((entry) => (
              <div key={entry.label} className={`context-part tone-${PART_TONE[entry.label] ?? "muted"}`} style={{ width: `${(entry.tokens / scale) * 100}%` }} />
            ))}
          </div>
          {parts.map((entry) => (
            <button key={entry.label} type="button" className="ctx-row" {...pick({ kind: "part", label: entry.label })}>
              <span className="ctx-row-name">
                <span className={`swatch tone-${PART_TONE[entry.label] ?? "muted"}`} aria-hidden="true" /> {entry.label}
              </span>
              <span className="figure">{formatTokens(entry.tokens)}</span>
            </button>
          ))}
          {overview && parts.length === 0 && <p className="panel-sub">Nothing to split yet: Pi has not been asked anything in this thread.</p>}
        </div>

        <div className="card">
          <div className="card-head">
            <h2>Memory</h2>
            <span className="panel-sub">
              {loaded.length} loaded · {formatTokens(loaded.reduce((sum, entry) => sum + entry.tokens, 0))}
            </span>
          </div>
          <p className="card-note">What Pi reads by itself when it starts in this thread's folder</p>
          {loaded.length === 0 && overview && <p className="panel-sub">No AGENTS.md or CLAUDE.md in this folder or above it.</p>}
          {loaded.map(memoryRow)}
          {available.length > 0 && <p className="card-note card-note-gap">Project notes in the knowledge base. Pi may read them; it is not handed them.</p>}
          {available.map(memoryRow)}
        </div>

        <div className="card">
          <div className="card-head">
            <h2>Folders in play</h2>
            <AddFolder dialog={hub.folderDialog} connection={connection} onAdded={load} />
          </div>
          {overview?.folders.length === 0 && <p className="panel-sub">This thread has no folder yet. Add one with + folder.</p>}
          {overview?.folders.map((entry) => (
            <button key={entry.path} type="button" className="ctx-row ctx-row-folder" {...pick({ kind: "folder", path: entry.path })}>
              <span className="ctx-row-line">
                <span className="ctx-row-name">
                  {entry.name} {entry.branch !== undefined && <span className="accent">{entry.branch}</span>}
                </span>
                <span className="panel-sub ctx-row-side">{entry.access === "write" ? "read and write" : "read only"}</span>
              </span>
              <span className="panel-sub card-path">{[tildePath(entry.path), entry.changed !== undefined ? `${entry.changed} ${entry.changed === 1 ? "file" : "files"} changed` : ""].filter(Boolean).join(" · ")}</span>
            </button>
          ))}
        </div>
        <p className="card-note">{tildePath(hub.kbRoot)} · on this Mac only</p>
      </aside>

      <ContextDetails overlay={overlayDetails} open={selection !== null} onClose={() => setSelection(null)}>
      <section className="ctx-detail" aria-live="polite">
        {overlayDetails && file && <button type="button" className="dock-back" onClick={() => { openInReader({ path: file.path }); setSelection(null); }}>Open in code reader</button>}
        {error !== "" && <p className="panel-note panel-error">{error}</p>}
        {overview === null ? (
          error === "" && selection !== null && <p className="reader-note">Reading the thread…</p>
        ) : file ? (
          <MemoryDetail key={file.path} file={file} connection={connection} refreshKey={refreshKey} />
        ) : folder ? (
          <FolderDetail key={folder.path} folder={folder} overview={overview} hub={hub} thread={thread} connection={connection} onOpenArtifact={onOpenArtifact} onOpenMemory={(path) => setSelection({ kind: "memory", path })} onChanged={load} />
        ) : part ? (
          <PartDetail key={part.label} part={part} overview={overview} app={app} onOpenMemory={(path) => setSelection({ kind: "memory", path })} />
        ) : selection?.kind === "outcome" ? (
          outcome.answer === null ? <p className="reader-note">{outcome.error || "Reading the outcome…"}</p> : <OutcomeDetail answer={outcome.answer} connection={connection} canAsk={canAsk} onChanged={outcome.reload} />
        ) : selection?.kind === "context" ? (
          <WholeDetail overview={overview} usedText={usedText} scale={scale} onOpenPart={(label) => setSelection({ kind: "part", label })} />
        ) : null}
      </section>
      </ContextDetails>
    </div>
  );
}

function ContextDetails({ overlay, open, onClose, children }: { overlay: boolean; open: boolean; onClose: () => void; children: React.ReactNode }) {
  const pane = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!overlay || !open) return;
    const previous = document.activeElement;
    pane.current?.focus();
    return () => { if (previous instanceof HTMLElement) previous.focus(); };
  }, [overlay, open]);
  if (!overlay) return children;
  if (!open) return null;
  return createPortal(
    <div className="quick-open context-detail-overlay" role="dialog" aria-modal="true" aria-label="Context details"
      onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}
      onKeyDown={(event) => {
        if (event.key === "Escape") { event.stopPropagation(); onClose(); }
        if (event.key === "Tab") {
          const controls = pane.current?.querySelectorAll<HTMLElement>('button, a[href], input, select, textarea, [tabindex="0"]');
          const first = controls?.[0];
          const last = controls?.[controls.length - 1];
          if (event.shiftKey && (document.activeElement === first || document.activeElement === pane.current)) { event.preventDefault(); last?.focus(); }
          else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
        }
      }}>
      <div className="context-detail-pane" ref={pane} tabIndex={-1}>
        <div className="dock-bar"><h2>Context details</h2><span className="spacer" /><button type="button" className="dock-button" onClick={onClose} aria-label="Close context details">×</button></div>
        {children}
      </div>
    </div>, document.body,
  );
}

/**
 * "+ folder": in the app, the Mac's folder dialog (the page never names the folder itself); in the browser form,
 * which has no dialog, a path typed here. The folder joins the thread shown, with read and write access.
 */
function AddFolder({ dialog, connection, onAdded }: { dialog: boolean; connection: Connection; onAdded: () => void }) {
  const [typing, setTyping] = useState(false);
  const [path, setPath] = useState("");
  const [error, setError] = useState("");
  const fail = (err: Error) => setError(err.message);
  if (!typing) {
    return (
      <span className="folder-add-wrap">
        <button type="button" className="link-button" title="Let Pi work in another folder in this thread. Folders can be added and removed at any time." onClick={() => (dialog ? connection.call({ kind: "choose_folder" }).catch(fail) : setTyping(true))}>
          + folder
        </button>
        {error !== "" && <span className="panel-error" role="alert"> {error}</span>}
      </span>
    );
  }
  return (
    <form
      className="folder-add-form"
      onSubmit={(event) => {
        event.preventDefault();
        connection.call({ kind: "add_folder", path: path.trim() }).then(() => {
          setTyping(false);
          setPath("");
          setError("");
          onAdded();
        }, fail);
      }}
    >
      <input autoFocus aria-label="Folder path" placeholder="/full/path/to/folder" value={path} onChange={(event) => setPath(event.target.value)} onKeyDown={(event) => event.key === "Escape" && (event.stopPropagation(), setTyping(false))} />
      <button type="submit" className="btn btn-quiet" disabled={path.trim() === ""}>Add</button>
      {error !== "" && <span className="panel-error" role="alert">{error}</span>}
    </form>
  );
}

/** The top of what is opened: its name, and a line about it. */
function DetailHead({ title, sub, children }: { title: string; sub: string; children?: React.ReactNode }) {
  return (
    <header className="ctx-detail-head">
      <div>
        <h1>{title}</h1>
        <p className="panel-sub">{sub}</p>
      </div>
      {children}
    </header>
  );
}

const share = (tokens: number, of: number): string => (of > 0 ? `${tokens / of < 0.01 && tokens > 0 ? "<1" : Math.round((tokens / of) * 100)}%` : "");

/** The context as a whole: each part with what it is, how large, and its share of what is used. */
function WholeDetail({ overview, usedText, scale, onOpenPart }: { overview: OverviewAnswer; usedText: string; scale: number; onOpenPart: (label: string) => void }) {
  const total = overview.parts.reduce((sum, part) => sum + part.tokens, 0);
  return (
    <>
      <DetailHead title="Context used" sub={`${usedText} · ${overview.messages} ${overview.messages === 1 ? "message" : "messages"}`} />
      <div className="context-bar ctx-bar-large" aria-hidden="true">
        {overview.parts.map((part) => (
          <div key={part.label} className={`context-part tone-${PART_TONE[part.label] ?? "muted"}`} style={{ width: `${(part.tokens / scale) * 100}%` }} />
        ))}
      </div>
      {overview.parts.length === 0 ? (
        <p className="ctx-text">Pi has not been asked anything in this thread, so there is nothing in its context to show yet. The memory files and folders on the left are what it will start from.</p>
      ) : (
        <div className="ctx-list">
          {overview.parts.map((part) => (
            <button key={part.label} type="button" className="ctx-item ctx-item-button" onClick={() => onOpenPart(part.label)}>
              <span className={`swatch tone-${PART_TONE[part.label] ?? "muted"}`} aria-hidden="true" />
              <span className="ctx-item-text">
                <span className="ctx-item-title">{part.label}</span>
                <span className="panel-sub">{PART_ABOUT[part.label] ?? ""}</span>
              </span>
              <span className="panel-sub ctx-item-share">{share(part.tokens, total)}</span>
              <span className="figure ctx-item-figure">{formatTokens(part.tokens)}</span>
            </button>
          ))}
        </div>
      )}
      <p className="ctx-foot">The total is Pi's own figure. The split is an estimate from text length, about four characters to a token; "System and tools" is what is left over.</p>
    </>
  );
}

/** Lines with a figure each, the largest first, and a bar that compares them. A long list starts short. */
function Entries({ entries, mono, onOpen, openTitle }: { entries: readonly ContextEntry[]; mono?: boolean; onOpen?: (key: string) => void; openTitle?: string }) {
  const [all, setAll] = useState(false);
  const most = Math.max(1, ...entries.map((entry) => entry.tokens));
  const listed = all ? entries : entries.slice(0, SHORT_LIST);
  return (
    <div className="ctx-list">
      {listed.map((entry) => {
        const inner = (
          <>
            <span className="ctx-item-text">
              <span className={`ctx-item-title${mono === true ? " ctx-mono" : ""}`}>{entry.title}</span>
              {entry.note !== "" && <span className="panel-sub ctx-item-note">{onOpen ? entry.note : <LinkedText text={entry.note} />}</span>}
              <span className="ctx-meter" aria-hidden="true">
                <span style={{ width: `${(entry.tokens / most) * 100}%` }} />
              </span>
            </span>
            <span className="figure ctx-item-figure">{formatTokens(entry.tokens)}</span>
          </>
        );
        return onOpen ? (
          <button key={entry.key} type="button" className="ctx-item ctx-item-button" title={openTitle ? `${openTitle}: ${entry.title}` : undefined} onClick={() => onOpen(entry.key)}>
            {inner}
          </button>
        ) : (
          <div key={entry.key} className="ctx-item">
            {inner}
          </div>
        );
      })}
      {entries.length > SHORT_LIST && (
        <button type="button" className="link-button ctx-more" onClick={() => setAll(!all)}>
          {all ? "Show the largest only" : `Show all ${entries.length}`}
        </button>
      )}
    </div>
  );
}

/** One part of the context, as what it is made of. */
function PartDetail({ part, overview, app, onOpenMemory }: { part: ContextPart; overview: OverviewAnswer; app: AppState | null; onOpenMemory: (path: string) => void }) {
  const total = overview.parts.reduce((sum, entry) => sum + entry.tokens, 0);
  const cwd = app?.project.cwd ?? "";
  const timeline = app?.timeline;
  const tools = app?.tools;
  const conversation = useMemo(() => (part.label === "Conversation" && timeline ? conversationSplit(timeline) : null), [part.label, timeline]);
  const files = useMemo(() => (part.label === "Files read" && tools ? filesRead(tools, timeline ?? [], cwd) : null), [part.label, tools, timeline, cwd]);
  const results = useMemo(() => (part.label === "Other tool results" && tools ? toolResults(tools, timeline ?? [], cwd) : null), [part.label, tools, timeline, cwd]);
  const seen = overview.parts.filter((entry) => entry.label !== "System and tools").reduce((sum, entry) => sum + entry.tokens, 0);
  const model = app?.session?.model;

  return (
    <>
      <DetailHead title={part.label} sub={`${formatTokens(part.tokens)} tokens · ${share(part.tokens, total)} of what is used`} />
      <p className="ctx-text">{PART_ABOUT[part.label] ?? ""}</p>

      {part.label === "System and tools" && (
        <>
          <p className="ctx-text">Pi reports one number: how full the window is. Pi Desk can see the memory files, the conversation and the tools' results, and estimates each from its length. This is what is left of Pi's number after those, so it also takes up whatever the estimates get wrong.</p>
          <dl className="ctx-facts">
            {model && (
              <>
                <dt>Model</dt>
                <dd>
                  {model.name} <span className="panel-sub">· {model.provider}</span>
                </dd>
              </>
            )}
            {overview.context.window !== null && (
              <>
                <dt>Context window</dt>
                <dd>{formatTokens(overview.context.window)} tokens</dd>
              </>
            )}
            {overview.context.used !== null && (
              <>
                <dt>Pi says is used</dt>
                <dd>{formatTokens(overview.context.used)} tokens</dd>
              </>
            )}
            <dt>Pi Desk can see</dt>
            <dd>about {formatTokens(seen)} tokens</dd>
            <dt>Left over</dt>
            <dd>{formatTokens(part.tokens)} tokens</dd>
          </dl>
        </>
      )}

      {part.label === "Memory files" && (
        <>
          <h2 className="ctx-heading">Loaded when Pi starts</h2>
          <Entries entries={overview.memory.filter((file) => file.how === "loaded").map((file) => ({ key: file.path, title: file.name, note: `${file.from} · ${tildePath(file.path)}`, tokens: file.tokens }))} onOpen={onOpenMemory} />
        </>
      )}

      {conversation && (
        <>
          <dl className="ctx-facts">
            <dt>You</dt>
            <dd>
              {conversation.yours.count} {conversation.yours.count === 1 ? "message" : "messages"} <span className="panel-sub">· about {formatTokens(conversation.yours.tokens)} tokens</span>
            </dd>
            <dt>Pi</dt>
            <dd>
              {conversation.pis.count} {conversation.pis.count === 1 ? "message" : "messages"} <span className="panel-sub">· about {formatTokens(conversation.pis.tokens)} tokens</span>
            </dd>
          </dl>
          <h2 className="ctx-heading">Longest messages</h2>
          <Entries entries={conversation.messages} />
        </>
      )}

      {files && (
        <>
          <h2 className="ctx-heading">
            Files <span className="panel-sub">{files.length}</span>
          </h2>
          <Entries entries={files} mono onOpen={(path) => !path.startsWith("(") && openInReader({ path })} openTitle="Open in the reader" />
        </>
      )}

      {results && (
        <>
          <h2 className="ctx-heading">By tool</h2>
          <Entries entries={results.byTool} mono />
          <h2 className="ctx-heading">Longest results</h2>
          <Entries entries={results.results} mono />
        </>
      )}

      {part.label !== "System and tools" && part.label !== "Memory files" && app === null && <p className="reader-note">The conversation is not loaded yet.</p>}
      {(conversation || files || results) && <p className="ctx-foot">Counted from the conversation as Pi Desk has it, by text length. After a compaction the window holds less than is listed here, and the figure at the top is brought down to Pi's own total.</p>}
    </>
  );
}

/** A memory file, as its text. */
function MemoryDetail({ file, connection, refreshKey }: { file: MemoryFile; connection: Connection; refreshKey: string }) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [source, setSource] = useState(false);
  const { path } = file;
  useEffect(() => {
    let current = true;
    connection.query({ type: "memory_file", path }).then(
      (answer) => {
        if (!current) return;
        setText(answer.text);
        setError("");
      },
      (err: Error) => current && setError(err.message),
    );
    return () => {
      current = false;
    };
  }, [connection, path, refreshKey]);
  const markdown = /\.md$/i.test(file.name);

  return (
    <>
      <DetailHead title={file.name} sub={`${file.from} · ${file.how === "loaded" ? "Pi reads it by itself when it starts" : "Pi may read it; it is not handed it"} · about ${formatTokens(file.tokens)} tokens`}>
        {markdown && text !== null && (
          <button type="button" className="btn btn-quiet" aria-pressed={source} onClick={() => setSource(!source)}>
            {source ? "Show it formatted" : "Show the source"}
          </button>
        )}
      </DetailHead>
      <p className="ctx-path">
        <FileLink target={{ path: file.path }} title="Open this file in the reader">
          {tildePath(file.path)}
        </FileLink>
      </p>
      {error !== "" && <p className="panel-note panel-error">{error}</p>}
      {text === null && error === "" && <p className="reader-note">Opening…</p>}
      {text !== null && text.trim() === "" && <p className="reader-note">The file is empty.</p>}
      {text !== null && (markdown && !source ? <div className="ctx-document"><Markdown text={text} /></div> : <pre className="output ctx-document ctx-source"><LinkedText text={text} /></pre>)}
    </>
  );
}

const ROLE_ABOUT: Record<OverviewFolder["role"], string> = {
  primary: "Pi's working folder: where it starts, and where its commands run.",
  extra: "A folder added to this thread, beside the working folder.",
  notes: "The project's notes in the knowledge base. Pi may read them; it is not handed them.",
  work: "This thread's own place in the knowledge base: its artifacts, snapshots and explainer are saved here.",
};

/** A folder: where it is, what Pi may do there, and what it holds that matters here. */
function FolderDetail({ folder, overview, hub, thread, connection, onOpenArtifact, onOpenMemory, onChanged }: { folder: OverviewFolder; overview: OverviewAnswer; hub: HubState; thread: ThreadInfo; connection: Connection; onOpenArtifact: (artifact: ArtifactInfo) => void; onOpenMemory: (path: string) => void; onChanged: () => void }) {
  // The memory picker: closed (null), or open with what is chosen in it so far.
  const [memory, setMemory] = useState<MemoryValue | null>(null);
  const [places, setPlaces] = useState<MemoryPlaces | null>(null);
  const [memoryError, setMemoryError] = useState("");
  const changeMemory = () => {
    setMemoryError("");
    // The work folder it has is offered only once it is there: before the first message it is a name, not a folder to pick.
    setMemory({ mode: "default", project: "", topic: overview.workDirExists ? (thread.memory.topic ?? null) : null });
    connection.query({ type: "memory_places" }).then(setPlaces, () => setPlaces({ projects: [] }));
  };
  const chosen = memory === null ? null : memoryChoice(memory, thread.memory.project);
  const saveMemory = () => {
    if (chosen === null) return;
    connection.call({ kind: "set_thread_memory", memory: chosen }).then(
      () => {
        setMemory(null);
        onChanged();
      },
      (err: Error) => setMemoryError(err.message),
    );
  };

  const inKb = folder.role === "notes" || folder.role === "work";
  const notes = overview.memory.filter((file) => file.how === "available");
  const [folderError, setFolderError] = useState("");
  const change = (msg: { kind: "set_folder_access"; path: string; access: "read" | "write" } | { kind: "remove_folder"; path: string }) =>
    connection.call(msg).then(() => {
      setFolderError("");
      onChanged();
    }, (err: Error) => setFolderError(err.message));
  const now = Date.now();
  const files = folder.changedFiles ?? [];

  return (
    <>
      <DetailHead title={folder.name} sub={ROLE_ABOUT[folder.role]}>
        {folder.role === "extra" && (
          <span className="folder-actions">
            <button type="button" className="btn btn-quiet" onClick={() => change({ kind: "set_folder_access", path: folder.path, access: folder.access === "write" ? "read" : "write" })}>
              {folder.access === "write" ? "Make read only" : "Allow changes"}
            </button>
            <button type="button" className="btn btn-quiet" title="Take the folder off this thread. Nothing in it is deleted." onClick={() => change({ kind: "remove_folder", path: folder.path })}>
              Remove from thread
            </button>
          </span>
        )}
        {folder.role === "work" && memory === null && (
          <button type="button" className="btn btn-quiet" onClick={changeMemory} title="Keep this thread's notes, artifacts and snapshots in another project or work folder of the knowledge base">
            Change…
          </button>
        )}
      </DetailHead>
      <dl className="ctx-facts">
        <dt>Where</dt>
        <dd className="ctx-mono">
          {tildePath(folder.path)}
          {folder.role === "work" && !overview.workDirExists ? <span className="panel-sub"> (made with the next message)</span> : null}
        </dd>
        <dt>Pi may</dt>
        <dd>{folder.access === "write" ? "read and write here" : "read here, not write"}</dd>
        {folderError !== "" && (
          <>
            <dt>Problem</dt>
            <dd className="panel-error" role="alert">{folderError}</dd>
          </>
        )}
        {folder.branch !== undefined && (
          <>
            <dt>Branch</dt>
            <dd className="accent">{folder.branch}</dd>
          </>
        )}
        {!inKb && (
          <>
            <dt>Used as</dt>
            <dd>
              {folder.worktree ? (
                <>
                  a worktree of <span className="ctx-mono">{tildePath(folder.worktree.repo)}</span>, made for this thread
                </>
              ) : (
                "the folder as it is"
              )}
            </dd>
          </>
        )}
      </dl>

      {memory !== null && (
        <form
          className="card memory-form"
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.stopPropagation(); // Esc closes this form; it must not also stop Pi's run
            setMemory(null);
          }}
          aria-label="Where this thread's memory is kept"
          onSubmit={(event) => {
            event.preventDefault();
            saveMemory();
          }}
        >
          <MemoryPicker places={places} kbRoot={hub.kbRoot} defaultProject={thread.memory.project} defaultLabel={`${thread.memory.project} (as now)`} newTopic="<named after the thread>" value={memory} onChange={setMemory} />
          <p className="card-note">Nothing is moved. What this thread saved before stays where it is, and Pi is told of the new place with your next message.</p>
          {memoryError !== "" && (
            <p className="panel-note panel-error" role="alert">
              {memoryError}
            </p>
          )}
          <div className="dialog-foot">
            <span className="spacer" />
            <button type="button" className="btn btn-quiet" onClick={() => setMemory(null)}>
              Cancel
            </button>
            <button type="submit" className="btn btn-send" disabled={chosen === null}>
              Keep it there
            </button>
          </div>
        </form>
      )}

      {!inKb && folder.changed !== undefined && (
        <>
          <h2 className="ctx-heading">
            Changed since the last commit <span className="panel-sub">{folder.changed}</span>
          </h2>
          {folder.changed === 0 ? (
            <p className="ctx-text">Nothing: the folder is as its last commit left it.</p>
          ) : (
            <ul className="ctx-files">
              {files.map((name) => (
                <li key={name}>{name}</li>
              ))}
              {folder.changed > files.length && <li className="panel-sub">and {folder.changed - files.length} more</li>}
            </ul>
          )}
        </>
      )}
      {!inKb && folder.changed === undefined && <p className="ctx-text">{folder.access === "read" ? "Pi cannot change anything here, so there is nothing to compare." : "Not a git repository, so what changed in it is not known."}</p>}

      {folder.role === "notes" && (
        <>
          <h2 className="ctx-heading">
            Notes <span className="panel-sub">{notes.length}</span>
          </h2>
          {notes.length === 0 ? <p className="ctx-text">No CONTEXT.md, DECISIONS.md or STATUS.md here yet.</p> : <Entries entries={notes.map((file) => ({ key: file.path, title: file.name, note: "", tokens: file.tokens }))} onOpen={onOpenMemory} />}
        </>
      )}

      {folder.role === "work" && (
        <>
          <h2 className="ctx-heading">
            Saved here <span className="panel-sub">{overview.artifacts.length}</span>
          </h2>
          {overview.artifacts.length === 0 ? <p className="ctx-text">Nothing yet. Ask for an explainer or a diagram under the conversation, or save a snapshot.</p> : <ArtifactsByContent artifacts={overview.artifacts} onOpen={onOpenArtifact} now={now} />}
        </>
      )}
    </>
  );
}
