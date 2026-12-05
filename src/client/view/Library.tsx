import { useEffect, useMemo, useState } from "react";
import { ARTIFACT_KIND_LABEL } from "../../shared/hub.ts";
import type { ArtifactInfo, ArtifactKind, HubState, ThreadInfo } from "../../shared/hub.ts";
import type { Connection } from "../net/connection.ts";
import { libraryCounts, libraryGroups, tildePath } from "../view-model/hub.ts";
import { ArtifactCard } from "./Artifacts.tsx";

/**
 * The knowledge base, as the thread you are in sees it: the artifacts of this
 * thread, by kind. That is the whole view unless you ask for more; "All
 * threads" then lists every work folder of every project, with a filter by
 * project. Without a thread open there is only that wider list.
 */
export function Library({ hub, thread, connection, refreshKey, onOpenArtifact, onOpenThread }: { hub: HubState; thread: ThreadInfo | null; connection: Connection; refreshKey: string; onOpenArtifact: (artifact: ArtifactInfo) => void; onOpenThread: (threadId: string) => void }) {
  const [everything, setEverything] = useState(false);
  const all = everything || thread === null;
  const [artifacts, setArtifacts] = useState<ArtifactInfo[] | null>(null);
  const [error, setError] = useState("");
  const [project, setProject] = useState<string | null>(null);
  const [kind, setKind] = useState<ArtifactKind | null>(null);
  const [text, setText] = useState("");

  useEffect(() => {
    setArtifacts(null);
    connection.query({ type: "artifacts", scope: all ? "all" : "thread" }).then(
      (answer) => {
        setArtifacts(answer);
        setError("");
      },
      (err: Error) => setError(err.message),
    );
  }, [connection, refreshKey, all, thread?.id]);

  const counts = useMemo(() => libraryCounts(artifacts ?? []), [artifacts]);
  const groups = useMemo(() => libraryGroups(hub, artifacts ?? [], { project: all ? project : null, kind, text }), [hub, artifacts, all, project, kind, text]);
  const workspaceOf = (name: string) => hub.workspaces.find((w) => w.kbProject === name)?.name;
  const now = Date.now();

  return (
    <div className="library">
      <aside className="library-filters" aria-label="Filters">
        {thread !== null && (
          <span className="segmented library-scope" role="group" aria-label="Whose artifacts">
            <button type="button" aria-pressed={!everything} className={everything ? "" : "current"} onClick={() => setEverything(false)}>
              This thread
            </button>
            <button type="button" aria-pressed={everything} className={everything ? "current" : ""} onClick={() => setEverything(true)}>
              All threads
            </button>
          </span>
        )}
        <input className="library-search" value={text} placeholder="Filter by name…" aria-label="Filter artifacts by name" onChange={(event) => setText(event.target.value)} />
        <p className="panel-heading">Kind</p>
        <button type="button" className={`filter${kind === null ? " current" : ""}`} aria-pressed={kind === null} onClick={() => setKind(null)}>
          <span>All</span>
          <span className="panel-sub">{artifacts?.length ?? 0}</span>
        </button>
        {counts.kinds.map((entry) => (
          <button key={entry.kind} type="button" className={`filter${kind === entry.kind ? " current" : ""}`} aria-pressed={kind === entry.kind} onClick={() => setKind(entry.kind)}>
            <span>{ARTIFACT_KIND_LABEL[entry.kind]}</span>
            <span className="panel-sub">{entry.count}</span>
          </button>
        ))}
        {all && <p className="panel-heading">Project</p>}
        {all && (
          <>
        <button type="button" className={`filter${project === null ? " current" : ""}`} aria-pressed={project === null} onClick={() => setProject(null)}>
          <span>All</span>
          <span className="panel-sub">{artifacts?.length ?? 0}</span>
        </button>
        <div className="library-projects">
          {counts.projects.map((entry) => (
            <button key={entry.project} type="button" className={`filter${project === entry.project ? " current" : ""}`} aria-pressed={project === entry.project} title={entry.project} onClick={() => setProject(entry.project)}>
              <span className="filter-name">{workspaceOf(entry.project) ?? entry.project}</span>
              <span className="panel-sub">{entry.count}</span>
            </button>
          ))}
        </div>
          </>
        )}
        <p className="card-note">{tildePath(hub.kbRoot)} · on this Mac only</p>
      </aside>
      <div className="library-main">
        {error !== "" && <p className="panel-note panel-error">{error}</p>}
        {artifacts === null && error === "" && <p className="reader-note">Reading the knowledge base…</p>}
        {artifacts !== null && groups.length === 0 && (
          <p className="reader-note">{artifacts.length === 0 ? all ? "Nothing in the knowledge base yet. Save a snapshot or make an explainer in a thread, and it appears here." : "This thread has saved nothing yet. Save a snapshot or make an explainer, and it appears here." : "Nothing matches these filters."}</p>
        )}
        {groups.map((group) => (
          <section key={group.key} className="library-group" aria-label={group.title}>
            <div className="library-group-head">
              <h2>{group.title}</h2>
              <span className="panel-sub">{group.sub}</span>
              <span className="spacer" />
              {group.threadId !== undefined && group.threadId !== thread?.id && (
                <button type="button" className="link-button" onClick={() => onOpenThread(group.threadId ?? "")}>
                  Open thread
                </button>
              )}
            </div>
            <div className="artifact-grid">
              {group.artifacts.map((artifact) => (
                <ArtifactCard key={artifact.rel} artifact={artifact} onOpen={onOpenArtifact} now={now} />
              ))}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
