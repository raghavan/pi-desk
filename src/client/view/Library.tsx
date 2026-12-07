import { useCallback, useEffect, useMemo, useState } from "react";
import { ARTIFACT_CONTENT_LABEL, ARTIFACT_REQUESTS, ARTIFACT_REQUEST_LABEL } from "../../shared/hub.ts";
import type { ArtifactContent, ArtifactInfo, ArtifactRequest, ExplainerAnswer, HubState, MemoryPlaces, OverviewAnswer, ThreadInfo } from "../../shared/hub.ts";
import type { Connection } from "../net/connection.ts";
import { formatTokens, relativeTime } from "../view-model/header.ts";
import { FileLink } from "./FileLink.tsx";
import { ACTIVITY_LABEL, libraryCounts, libraryGroups, tildePath } from "../view-model/hub.ts";
import { ArtifactsByContent } from "./Artifacts.tsx";
import { Explainer } from "./Explainer.tsx";
import { MemoryPicker, memoryChoice } from "./MemoryPicker.tsx";
import type { MemoryValue } from "./MemoryPicker.tsx";

const PART_TONE: Record<string, string> = { "System and tools": "muted", "Memory files": "warn", Conversation: "accent", "Files read": "text", "Other tool results": "user" };

export interface LibraryProps {
  hub: HubState;
  thread: ThreadInfo | null;
  /** The library: what every thread saved, instead of the open thread's own. */
  everything: boolean;
  connection: Connection;
  /** Changes when the view should be read again: a run ended, a snapshot was saved. */
  refreshKey: string;
  canAsk: boolean;
  onOpenArtifact: (artifact: ArtifactInfo) => void;
  onOpenThread: (threadId: string) => void;
  onMake: (kind: ArtifactRequest) => void;
  onSnapshot: () => void;
}

/**
 * The knowledge base, as the thread you are in sees it. On the left, what Pi
 * is working from: how full its context is and with what, the memory files,
 * the folders in play. Beside it, what the thread has saved: its explainer
 * first, as the one large card, then the rest under what they hold (video,
 * audio, images and diagrams, web pages, documents, code, data).
 *
 * The library (opened from the sidebar) is what every thread saved: one group
 * per thread, the one that saved something most recently first, and in each
 * its artifacts under what they hold. Filters by type and project are on the
 * left. Without a thread open there is only the library.
 */
export function Library({ hub, thread, everything, connection, refreshKey, canAsk, onOpenArtifact, onOpenThread, onMake, onSnapshot }: LibraryProps) {
  const all = everything || thread === null;
  const [artifacts, setArtifacts] = useState<ArtifactInfo[] | null>(null);
  const [error, setError] = useState("");
  const [project, setProject] = useState<string | null>(null);
  const [content, setContent] = useState<ArtifactContent | null>(null);
  const [text, setText] = useState("");
  const [openOnly, setOpenOnly] = useState(true);
  // Of the thread: its figures and its explainer.
  const [overview, setOverview] = useState<OverviewAnswer | null>(null);
  const [explainer, setExplainer] = useState<ExplainerAnswer | null>(null);
  const [narrating, setNarrating] = useState(false);
  // The memory picker: closed (null), or open with what is chosen in it so far.
  const [memory, setMemory] = useState<MemoryValue | null>(null);
  const [places, setPlaces] = useState<MemoryPlaces | null>(null);
  const [memoryError, setMemoryError] = useState("");
  const threadId = thread?.id;

  const load = useCallback(() => {
    connection.query({ type: "artifacts", scope: all ? "all" : "thread" }).then(
      (answer) => {
        setArtifacts(answer);
        setError("");
      },
      (err: Error) => setError(err.message),
    );
    if (threadId === undefined) return;
    connection.query({ type: "overview" }).then(setOverview, (err: Error) => setError(err.message));
    connection.query({ type: "explainer" }).then(setExplainer, () => undefined);
  }, [connection, all, threadId]);
  useEffect(() => setArtifacts(null), [all, threadId]);
  useEffect(load, [load, refreshKey]);
  // Another thread: its memory is another matter.
  useEffect(() => setMemory(null), [threadId]);

  const changeMemory = () => {
    if (thread === null) return;
    setMemoryError("");
    // The work folder it has is offered only once it is there: before the first message it is a name, not a folder to pick.
    setMemory({ mode: "default", project: "", topic: overview?.workDirExists ? (thread.memory.topic ?? null) : null });
    connection.query({ type: "memory_places" }).then(setPlaces, () => setPlaces({ projects: [] }));
  };
  const chosenMemory = memory === null || thread === null ? null : memoryChoice(memory, thread.memory.project);
  const saveMemory = () => {
    if (chosenMemory === null) return;
    connection.call({ kind: "set_thread_memory", memory: chosenMemory }).then(
      () => {
        setMemory(null);
        load();
      },
      (err: Error) => setMemoryError(err.message),
    );
  };
  const narrate = () => {
    setNarrating(true);
    connection
      .call({ kind: "build_narration" })
      .catch(() => undefined) // the reason is shown in the banner
      .finally(() => {
        setNarrating(false);
        load();
      });
  };

  const hasExplainer = explainer !== null && (explainer.script !== null || explainer.video !== undefined);
  // The explainer is the large card; the list under it is the rest.
  const listed = useMemo(() => {
    const shown = all || !hasExplainer ? (artifacts ?? []) : (artifacts ?? []).filter((artifact) => artifact.kind !== "explainer");
    // Open threads only: what a thread still in the sidebar owns. Folders of deleted or archived threads drop out.
    return all && openOnly ? shown.filter((artifact) => artifact.threadId !== undefined && hub.threads.some((t) => t.id === artifact.threadId)) : shown;
  }, [artifacts, all, hasExplainer, openOnly, hub.threads]);
  const counts = useMemo(() => libraryCounts(listed), [listed]);
  const groups = useMemo(() => libraryGroups(hub, listed, { project: all ? project : null, content, text }), [hub, listed, all, project, content, text]);
  const workspaceOf = (name: string) => hub.workspaces.find((w) => w.kbProject === name)?.name;
  const now = Date.now();

  const search = <input className="library-search" value={text} placeholder="Filter by name…" aria-label="Filter artifacts by name" onChange={(event) => setText(event.target.value)} />;
  const typeFilters = (
    <>
      <button type="button" className={`filter${content === null ? " current" : ""}`} aria-pressed={content === null} onClick={() => setContent(null)}>
        <span>All</span>
        <span className="panel-sub">{listed.length}</span>
      </button>
      {counts.contents.map((entry) => (
        <button key={entry.content} type="button" className={`filter${content === entry.content ? " current" : ""}`} aria-pressed={content === entry.content} onClick={() => setContent(entry.content)}>
          <span>{ARTIFACT_CONTENT_LABEL[entry.content]}</span>
          <span className="panel-sub">{entry.count}</span>
        </button>
      ))}
    </>
  );
  const nothing = artifacts !== null && groups.length === 0 && (
    <p className="reader-note">{listed.length > 0 ? "Nothing matches these filters." : all && openOnly && (artifacts?.length ?? 0) > 0 ? "No open thread has saved anything yet. Untick Open threads only to see what closed threads left." : all ? "Nothing in the knowledge base yet. Save a snapshot or make an explainer in a thread, and it appears here." : hasExplainer ? "Nothing else saved yet." : "This thread has saved nothing yet. Save a snapshot or make an explainer, and it appears here."}</p>
  );

  if (all || thread === null) {
    return (
      <div className="library">
        <aside className="library-filters" aria-label="Filters">
          <p className="card-note library-name-note">Everything your threads have saved, thread by thread.</p>
          {search}
          <label className="library-check" title="Show only what threads still in the sidebar have saved">
            <input type="checkbox" checked={openOnly} onChange={(event) => setOpenOnly(event.target.checked)} />
            <span>Open threads only</span>
          </label>
          <p className="panel-heading">Type</p>
          {typeFilters}
          <p className="panel-heading">Project</p>
          <button type="button" className={`filter${project === null ? " current" : ""}`} aria-pressed={project === null} onClick={() => setProject(null)}>
            <span>All</span>
            <span className="panel-sub">{listed.length}</span>
          </button>
          <div className="library-projects">
            {counts.projects.map((entry) => (
              <button key={entry.project} type="button" className={`filter${project === entry.project ? " current" : ""}`} aria-pressed={project === entry.project} title={entry.project} onClick={() => setProject(entry.project)}>
                <span className="filter-name">{workspaceOf(entry.project) ?? entry.project}</span>
                <span className="panel-sub">{entry.count}</span>
              </button>
            ))}
          </div>
          <p className="card-note">{tildePath(hub.kbRoot)} · on this Mac only</p>
        </aside>
        <div className="library-main">
          {error !== "" && <p className="panel-note panel-error">{error}</p>}
          {artifacts === null && error === "" && <p className="reader-note">Reading the knowledge base…</p>}
          {nothing}
          {groups.map((group) => (
            <section key={group.key} className="library-group" aria-label={group.title}>
              <div className="library-group-head">
                <h2>{group.title}</h2>
                <span className="panel-sub">
                  {group.sub} · {group.artifacts.length} {group.artifacts.length === 1 ? "artifact" : "artifacts"}
                </span>
                <span className="spacer" />
                {group.threadId !== undefined && (
                  <button type="button" className="link-button" onClick={() => onOpenThread(group.threadId ?? "")}>
                    Open thread
                  </button>
                )}
              </div>
              <div className="library-types">
                <ArtifactsByContent artifacts={group.artifacts} onOpen={onOpenArtifact} now={now} />
              </div>
            </section>
          ))}
        </div>
      </div>
    );
  }

  const workspace = hub.workspaces.find((w) => w.id === thread.workspaceId);
  const context = overview?.context;
  const shown = overview?.parts.reduce((sum, part) => sum + part.tokens, 0) ?? 0;
  const scale = Math.max(context?.window ?? 0, shown, 1);
  const loaded = overview?.memory.filter((file) => file.how === "loaded") ?? [];
  const available = overview?.memory.filter((file) => file.how === "available") ?? [];

  return (
    <div className="library">
      <aside className="library-context" aria-label="Context, memory and folders">
        <div className="card">
          <div className="card-head">
            <h2>Context used</h2>
            <span className="panel-sub">
              {context?.used != null && context.window !== null ? `${formatTokens(context.used)} of ${formatTokens(context.window)}${context.percent !== null ? ` · ${Math.round(context.percent)}%` : ""}` : overview ? "Pi has not said yet" : "…"}
            </span>
          </div>
          <div className="context-bar" role="img" aria-label={overview ? `Context: ${overview.parts.map((part) => `${formatTokens(part.tokens)} ${part.label.toLowerCase()}`).join(", ")}` : "Context"}>
            {overview?.parts.map((part) => (
              <div key={part.label} className={`context-part tone-${PART_TONE[part.label] ?? "muted"}`} style={{ width: `${(part.tokens / scale) * 100}%` }} />
            ))}
          </div>
          <div className="context-legend">
            {overview?.parts.map((part) => (
              <div key={part.label}>
                <span>
                  <span className={`swatch tone-${PART_TONE[part.label] ?? "muted"}`} aria-hidden="true" /> {part.label}
                </span>
                <span className="figure">{formatTokens(part.tokens)}</span>
              </div>
            ))}
          </div>
          <p className="card-note">The total is Pi's own figure. The split is an estimate from text length; "System and tools" is what is left over.</p>
        </div>

        <div className="card">
          <div className="card-head">
            <h2>Memory</h2>
            <span className="panel-sub">
              {loaded.length} loaded · {formatTokens(loaded.reduce((sum, file) => sum + file.tokens, 0))}
            </span>
          </div>
          <p className="card-note">What Pi reads by itself when it starts in this thread's folder</p>
          {loaded.length === 0 && overview && <p className="panel-sub">No AGENTS.md or CLAUDE.md in this folder or above it.</p>}
          {loaded.map((file) => (
            <div key={file.path} className="card-row" title={tildePath(file.path)}>
              <span>
                <FileLink target={{ path: file.path }}>{file.name}</FileLink> <span className="panel-sub">· {file.from}</span>
              </span>
              <span className="panel-sub">{formatTokens(file.tokens)}</span>
            </div>
          ))}
          {available.length > 0 && <p className="card-note card-note-gap">Project notes in the knowledge base. Pi may read them; it is not handed them.</p>}
          {available.map((file) => (
            <div key={file.path} className="card-row" title={tildePath(file.path)}>
              <span>
                <FileLink target={{ path: file.path }}>{file.name}</FileLink> <span className="panel-sub">· {file.from}</span>
              </span>
              <span className="panel-sub">{formatTokens(file.tokens)}</span>
            </div>
          ))}
        </div>

        <div className="card">
          <div className="card-head">
            <h2>Folders in play</h2>
          </div>
          {overview?.folders.length === 0 && <p className="panel-sub">This thread has no folder. Add one under the message box, in the conversation.</p>}
          {overview?.folders.map((folder) => (
            <div key={folder.path} className="card-folder">
              <div className="card-row card-row-plain">
                <span>
                  {folder.name} {folder.branch !== undefined && <span className="accent">{folder.branch}</span>}
                </span>
                <span className="panel-sub">{folder.access === "write" ? "read and write" : "read only"}</span>
              </div>
              <div className="panel-sub card-path">
                {[folder.role === "primary" ? "Pi's working folder" : "", folder.worktree ? "worktree" : folder.role === "primary" || folder.role === "extra" ? "folder as it is" : "", tildePath(folder.path), folder.changed !== undefined ? `${folder.changed} ${folder.changed === 1 ? "file" : "files"} changed` : ""].filter(Boolean).join(" · ")}
              </div>
            </div>
          ))}
        </div>
        <p className="card-note">{tildePath(hub.kbRoot)} · on this Mac only</p>
      </aside>

      <div className="library-main">
        <div className="library-head">
          <div className="library-title">
            <p className="devtools-eyebrow">Dev Tools</p>
            <h1>{thread.title}</h1>
            <p className="panel-sub">
              {workspace?.name ?? ""} · started {relativeTime(thread.created, now)} · {overview ? `${overview.messages} ${overview.messages === 1 ? "message" : "messages"}` : "…"} · {ACTIVITY_LABEL[thread.activity]} · last active {relativeTime(thread.lastActive, now)}
            </p>
          </div>
          <button type="button" className="btn btn-quiet" onClick={onSnapshot} title="Save where this thread stands (folders, branches, changed files, figures and your note) to the knowledge base. The conversation is not copied.">
            Save snapshot
          </button>
          <button type="button" className="btn btn-send" disabled={!canAsk} onClick={() => onMake("explainer")} title={canAsk ? "Ask Pi, in this thread, to write the explainer" : "Pi is working, or not running"}>
            {explainer?.script ? "Update explainer" : "Make explainer"}
          </button>
        </div>
        {error !== "" && <p className="panel-note panel-error">{error}</p>}

        <section className="card card-flush library-hero" aria-label="Explainer">
          {explainer !== null && hasExplainer ? (
            <Explainer answer={explainer} onNarrate={narrate} narrating={narrating} />
          ) : (
            <div className="explainer-empty">
              <p>{explainer?.problem ?? "This thread has no explainer yet."}</p>
              <p className="panel-sub">An explainer is a short walkthrough of the thread: a few scenes, each with a picture and a few spoken lines. Pi writes it from the conversation; Pi Desk plays it and can narrate it with Kokoro, on this Mac.</p>
            </div>
          )}
        </section>

        <div className="library-section-head">
          <h2>ARTIFACTS · {listed.length}</h2>
          <span className="spacer" />
          {ARTIFACT_REQUESTS.filter((kind) => kind !== "explainer").map((kind) => (
            <button key={kind} type="button" className="link-button" disabled={!canAsk} onClick={() => onMake(kind)}>
              + {ARTIFACT_REQUEST_LABEL[kind]}
            </button>
          ))}
        </div>
        {overview && memory === null && (
          <p className="panel-sub memory-line">
            <span className="dialog-path">
              This thread's memory is {tildePath(overview.workDir)}
              {overview.workDirExists ? "" : " (made with the next message)"}
            </span>
            <button type="button" className="link-button" onClick={changeMemory} title="Keep this thread's notes, artifacts and snapshots in another project or work folder of the knowledge base">
              Change…
            </button>
          </p>
        )}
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
              <button type="submit" className="btn btn-send" disabled={chosenMemory === null}>
                Keep it there
              </button>
            </div>
          </form>
        )}
        {listed.length > 0 && (
          <div className="library-bar" role="group" aria-label="Filters">
            {search}
            {typeFilters}
          </div>
        )}
        {artifacts === null && error === "" && <p className="reader-note">Reading the knowledge base…</p>}
        {nothing}
        <div>
          <ArtifactsByContent artifacts={groups.flatMap((group) => group.artifacts)} onOpen={onOpenArtifact} now={now} />
        </div>
      </div>
    </div>
  );
}
