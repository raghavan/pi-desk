import { useCallback, useEffect, useState } from "react";
import { ARTIFACT_REQUESTS, ARTIFACT_REQUEST_LABEL } from "../../shared/hub.ts";
import type { ArtifactInfo, ArtifactRequest, ExplainerAnswer, HubState, MemoryPlaces, OverviewAnswer, ThreadInfo } from "../../shared/hub.ts";
import type { Connection } from "../net/connection.ts";
import { formatTokens, relativeTime } from "../view-model/header.ts";
import { ACTIVITY_LABEL, tildePath } from "../view-model/hub.ts";
import { ArtifactCard } from "./Artifacts.tsx";
import { Explainer } from "./Explainer.tsx";
import { MemoryPicker, memoryChoice } from "./MemoryPicker.tsx";
import type { MemoryValue } from "./MemoryPicker.tsx";

const PART_TONE: Record<string, string> = { "System and tools": "muted", "Memory files": "warn", Conversation: "accent", "Files read": "text", "Other tool results": "user" };

export interface OverviewProps {
  hub: HubState;
  thread: ThreadInfo;
  connection: Connection;
  /** Changes when the overview should be read again: a run ended, a snapshot was saved. */
  refreshKey: string;
  canAsk: boolean;
  onOpenArtifact: (artifact: ArtifactInfo) => void;
  onMake: (kind: ArtifactRequest) => void;
  onSnapshot: () => void;
}

/**
 * One thread at a glance: its explainer, how full Pi's context is and with
 * what, the memory files Pi works from, the folders in play, and what the
 * thread has saved to the knowledge base.
 */
export function Overview({ hub, thread, connection, refreshKey, canAsk, onOpenArtifact, onMake, onSnapshot }: OverviewProps) {
  const [overview, setOverview] = useState<OverviewAnswer | null>(null);
  const [explainer, setExplainer] = useState<ExplainerAnswer | null>(null);
  const [error, setError] = useState("");
  const [narrating, setNarrating] = useState(false);
  // The memory picker: closed (null), or open with what is chosen in it so far.
  const [memory, setMemory] = useState<MemoryValue | null>(null);
  const [places, setPlaces] = useState<MemoryPlaces | null>(null);
  const [memoryError, setMemoryError] = useState("");

  const load = useCallback(() => {
    connection.query({ type: "overview" }).then(
      (answer) => {
        setOverview(answer);
        setError("");
      },
      (err: Error) => setError(err.message),
    );
    connection.query({ type: "explainer" }).then(setExplainer, () => undefined);
  }, [connection]);
  useEffect(load, [load, refreshKey, thread.id]);
  // Another thread: its memory is another matter.
  useEffect(() => setMemory(null), [thread.id]);

  const changeMemory = () => {
    setMemoryError("");
    // The work folder it has is offered only once it is there: before the first message it is a name, not a folder to pick.
    setMemory({ mode: "default", project: "", topic: overview?.workDirExists ? (thread.memory.topic ?? null) : null });
    connection.query({ type: "memory_places" }).then(setPlaces, () => setPlaces({ projects: [] }));
  };
  const chosenMemory = memory === null ? null : memoryChoice(memory, thread.memory.project);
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

  const workspace = hub.workspaces.find((w) => w.id === thread.workspaceId);
  const now = Date.now();
  const context = overview?.context;
  const shown = overview?.parts.reduce((sum, part) => sum + part.tokens, 0) ?? 0;
  const scale = Math.max(context?.window ?? 0, shown, 1);
  const loaded = overview?.memory.filter((file) => file.how === "loaded") ?? [];
  const available = overview?.memory.filter((file) => file.how === "available") ?? [];

  return (
    <div className="overview">
      <div className="overview-head">
        <div className="overview-title">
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
      <div className="overview-body">
        <section className="overview-main" aria-label="Explainer and artifacts">
          <div className="card card-flush">
            {explainer?.script || explainer?.video !== undefined ? (
              <Explainer answer={explainer} onNarrate={narrate} narrating={narrating} />
            ) : (
              <div className="explainer-empty">
                <p>{explainer?.problem ?? "This thread has no explainer yet."}</p>
                <p className="panel-sub">An explainer is a short walkthrough of the thread: a few scenes, each with a picture and a few spoken lines. Pi writes it from the conversation; Pi Desk plays it and can narrate it with Kokoro, on this Mac.</p>
              </div>
            )}
          </div>
          <div className="overview-section-head">
            <h2>ARTIFACTS · {overview?.artifacts.length ?? 0}</h2>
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
                {overview.artifacts.length === 0 ? "Nothing saved yet. " : ""}This thread's memory is {tildePath(overview.workDir)}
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
          <div className="artifact-grid">
            {overview?.artifacts.map((artifact) => (
              <ArtifactCard key={artifact.rel} artifact={artifact} onOpen={onOpenArtifact} now={now} />
            ))}
          </div>
        </section>

        <section className="overview-side" aria-label="Context, memory and folders">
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
                  {file.name} <span className="panel-sub">· {file.from}</span>
                </span>
                <span className="panel-sub">{formatTokens(file.tokens)}</span>
              </div>
            ))}
            {available.length > 0 && <p className="card-note card-note-gap">Project notes in the knowledge base. Pi may read them; it is not handed them.</p>}
            {available.map((file) => (
              <div key={file.path} className="card-row" title={tildePath(file.path)}>
                <span>
                  {file.name} <span className="panel-sub">· {file.from}</span>
                </span>
                <span className="panel-sub">{formatTokens(file.tokens)}</span>
              </div>
            ))}
          </div>

          <div className="card">
            <div className="card-head">
              <h2>Folders in play</h2>
            </div>
            {overview?.folders.length === 0 && <p className="panel-sub">This thread has no folder. Add one from the header.</p>}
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
        </section>
      </div>
    </div>
  );
}
