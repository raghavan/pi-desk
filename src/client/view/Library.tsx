import { useCallback, useEffect, useMemo, useState } from "react";
import { ARTIFACT_CONTENT_LABEL } from "../../shared/hub.ts";
import type { ArtifactContent, ArtifactInfo, HubState } from "../../shared/hub.ts";
import type { Connection } from "../net/connection.ts";
import { libraryCounts, libraryGroups, tildePath } from "../view-model/hub.ts";
import { ArtifactsByContent } from "./Artifacts.tsx";

export interface LibraryProps {
  hub: HubState;
  connection: Connection;
  /** Changes when the view should be read again: a run ended, a snapshot was saved. */
  refreshKey: string;
  onOpenArtifact: (artifact: ArtifactInfo) => void;
  onOpenThread: (threadId: string) => void;
}

/**
 * The library (opened from the sidebar): what every thread saved to the
 * knowledge base. One group per thread, the one that saved something most
 * recently first, and in each its artifacts under what they hold (video,
 * audio, images and diagrams, web pages, documents, code, data). Filters by
 * type and project are on the left.
 *
 * What the open thread itself works from and has saved is in Dev Tools and the
 * artifacts panel, beside the conversation.
 */
export function Library({ hub, connection, refreshKey, onOpenArtifact, onOpenThread }: LibraryProps) {
  const [artifacts, setArtifacts] = useState<ArtifactInfo[] | null>(null);
  const [error, setError] = useState("");
  const [project, setProject] = useState<string | null>(null);
  const [content, setContent] = useState<ArtifactContent | null>(null);
  const [text, setText] = useState("");
  const [openOnly, setOpenOnly] = useState(true);

  const load = useCallback(() => {
    connection.query({ type: "artifacts", scope: "all" }).then(
      (answer) => {
        setArtifacts(answer);
        setError("");
      },
      (err: Error) => setError(err.message),
    );
  }, [connection]);
  useEffect(load, [load, refreshKey]);

  // Open threads only: what a thread still in the sidebar owns. Folders of deleted or archived threads drop out.
  const listed = useMemo(() => {
    const shown = artifacts ?? [];
    return openOnly ? shown.filter((artifact) => artifact.threadId !== undefined && hub.threads.some((t) => t.id === artifact.threadId)) : shown;
  }, [artifacts, openOnly, hub.threads]);
  const counts = useMemo(() => libraryCounts(listed), [listed]);
  const groups = useMemo(() => libraryGroups(hub, listed, { project, content, text }), [hub, listed, project, content, text]);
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
    <p className="reader-note">{listed.length > 0 ? "Nothing matches these filters." : openOnly && artifacts.length > 0 ? "No open thread has saved anything yet. Untick Open threads only to see what closed threads left." : "Nothing in the knowledge base yet. Ask Pi in a thread for an explainer, a diagram or a summary: what it saves appears here."}</p>
  );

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
