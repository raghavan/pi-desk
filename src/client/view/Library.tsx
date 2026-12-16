import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { ARTIFACT_CONTENT_LABEL } from "../../shared/hub.ts";
import type { ArchivedConversation, ArchivedThread, ArtifactContent, ArtifactInfo, HubState } from "../../shared/hub.ts";
import type { Connection } from "../net/connection.ts";
import { relativeTime } from "../view-model/header.ts";
import { fileName, libraryCounts, libraryItems, libraryNote, madeIn, projectCounts, savedCounts, stepChoice, tildePath } from "../view-model/hub.ts";
import { ArtifactBody, VideoFrame, glyphOf, kbUrl } from "./Artifacts.tsx";
import { FileLink } from "./FileLink.tsx";
import { Markdown } from "./Markdown.tsx";

export interface LibraryProps {
  hub: HubState;
  connection: Connection;
  /** Changes when the view should be read again: a run ended. */
  refreshKey: string;
  onOpenThread: (threadId: string) => void;
}

/** What the list shows: every artifact (null), those of one content type, or the archived threads. */
type Shown = ArtifactContent | "archived" | null;

/**
 * The library (opened from the sidebar): what every thread saved to the
 * knowledge base, and the threads that were archived.
 *
 * Three columns: the filters, a list, and the entry chosen in the list shown
 * in full. A row says what the entry is without opening it: its title, a line
 * the file says of itself, the thread that made it, its file name and age.
 * An archived thread is shown as its conversation, read only, with a button
 * that puts it back in the sidebar to carry on.
 */
export function Library({ hub, connection, refreshKey, onOpenThread }: LibraryProps) {
  const [artifacts, setArtifacts] = useState<ArtifactInfo[] | null>(null);
  const [archived, setArchived] = useState<{ text: string; threads: ArchivedThread[] } | null>(null);
  const [archivedCount, setArchivedCount] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [project, setProject] = useState<string | null>(null);
  const [shown, setShown] = useState<Shown>(null);
  const [text, setText] = useState("");
  const [openOnly, setOpenOnly] = useState(true);
  const [chosen, setChosen] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);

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

  // Archived threads are searched on the server: the words may be in what you wrote, which only the server can read.
  // With no words they are all listed, which also gives the count beside the filter.
  const searched = shown === "archived" ? text.trim() : "";
  useEffect(() => {
    let current = true;
    const timer = setTimeout(
      () =>
        connection.query({ type: "archived_threads", text: searched }).then(
          (threads) => {
            if (!current) return;
            setArchived({ text: searched, threads });
            if (searched === "") setArchivedCount(threads.length);
          },
          (err: Error) => current && setError(err.message),
        ),
      searched === "" ? 0 : 250,
    );
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [connection, searched, refreshKey]);

  // Open threads only: what a thread still in the sidebar owns. Folders of deleted or archived threads drop out.
  const listed = useMemo(() => {
    const all = artifacts ?? [];
    return openOnly ? all.filter((artifact) => artifact.threadId !== undefined && hub.threads.some((t) => t.id === artifact.threadId)) : all;
  }, [artifacts, openOnly, hub.threads]);
  const counts = useMemo(() => libraryCounts(listed), [listed]);
  const saved = useMemo(() => savedCounts(artifacts ?? []), [artifacts]);
  const archivedThreads = archived?.threads ?? [];
  const items = useMemo(() => (shown === "archived" ? [] : libraryItems(listed, { project, content: shown, text })), [listed, project, shown, text]);
  const threads = useMemo(() => (shown === "archived" ? archivedThreads.filter((thread) => project === null || thread.project === project) : []), [shown, archivedThreads, project]);
  const keys = shown === "archived" ? threads.map((thread) => thread.id) : items.map((artifact) => artifact.rel);
  const choice = chosen !== null && keys.includes(chosen) ? chosen : (keys[0] ?? null);
  const projects = shown === "archived" ? projectCounts(archivedThreads) : counts.projects;
  const workspaceOf = (name: string) => hub.workspaces.find((w) => w.kbProject === name)?.name;
  const now = Date.now();

  const show = (next: Shown) => {
    setShown(next);
    setProject(null); // a project of one list may have nothing in the other
  };

  const onListKey = (event: KeyboardEvent) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    setChosen(stepChoice(keys, choice, event.key === "ArrowDown" ? 1 : -1));
    // Focus follows the choice, so the list scrolls to it and the next key press goes on from there.
    requestAnimationFrame(() => list.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus());
  };

  const filterButton = (key: string, label: string, count: number | null, current: boolean, onClick: () => void) => (
    <button key={key} type="button" className={`filter${current ? " current" : ""}`} aria-pressed={current} onClick={onClick}>
      <span className="filter-name">{label}</span>
      <span className="panel-sub">{count ?? ""}</span>
    </button>
  );

  const nothing = libraryNote({ archived: shown === "archived", searched: archived === null ? null : archived.text, project, artifacts: artifacts?.length ?? null, listed: listed.length, openOnly, failed: error !== "" });
  const count = shown === "archived" ? threads.length : items.length;
  const label = shown === "archived" ? (count === 1 ? "archived thread" : "archived threads") : shown === null ? (count === 1 ? "artifact" : "artifacts") : ARTIFACT_CONTENT_LABEL[shown].toLowerCase();

  return (
    <div className="library">
      <aside className="library-filters" aria-label="Filters">
        <p className="card-note library-name-note">Everything your threads have saved, and the threads you archived.</p>
        <input
          className="library-search"
          value={text}
          placeholder={shown === "archived" ? "Search titles and your messages…" : "Filter by name…"}
          aria-label={shown === "archived" ? "Search archived threads by title and by what you wrote" : "Filter artifacts by name"}
          onChange={(event) => setText(event.target.value)}
        />
        {shown !== "archived" && (
          <label className="library-check" title="Show only what threads still in the sidebar have saved">
            <input type="checkbox" checked={openOnly} onChange={(event) => setOpenOnly(event.target.checked)} />
            <span>Open threads only</span>
          </label>
        )}
        <p className="panel-heading">Type</p>
        {filterButton("all", "All", listed.length, shown === null, () => show(null))}
        {counts.contents.map((entry) => filterButton(entry.content, ARTIFACT_CONTENT_LABEL[entry.content], entry.count, shown === entry.content, () => show(entry.content)))}
        <p className="panel-heading">Threads</p>
        {filterButton("archived", "Archived threads", archivedCount, shown === "archived", () => show("archived"))}
        <p className="panel-heading">Project</p>
        {filterButton("any", "All", shown === "archived" ? archivedThreads.length : listed.length, project === null, () => setProject(null))}
        <div className="library-projects">
          {projects.map((entry) => filterButton(entry.project, workspaceOf(entry.project) ?? entry.project, entry.count, project === entry.project, () => setProject(entry.project)))}
        </div>
        <p className="card-note">{tildePath(hub.kbRoot)} · on this Mac only</p>
      </aside>

      <div className="library-list" ref={list} role="listbox" aria-label={label} onKeyDown={onListKey}>
        <p className="library-list-head">
          {count} {label}
          {shown === "archived" && archived !== null && archived.text !== "" ? " · title or your words" : " · newest first"}
        </p>
        {error !== "" && <p className="panel-note panel-error">{error}</p>}
        {count === 0 && nothing !== "" && <p className="reader-note library-nothing">{nothing}</p>}
        {shown === "archived" &&
          threads.map((thread) => (
            <ArchivedRow key={thread.id} thread={thread} chosen={thread.id === choice} saved={thread.topic === undefined ? 0 : (saved.get(`${thread.project}/${thread.topic}`) ?? 0)} workspace={hub.workspaces.find((w) => w.id === thread.workspaceId)?.name} now={now} onChoose={() => setChosen(thread.id)} />
          ))}
        {shown === "image" ? (
          <div className="library-tiles">
            {items.map((artifact) => (
              <button key={artifact.rel} type="button" role="option" aria-selected={artifact.rel === choice} className="library-tile" title={tildePath(artifact.path)} onClick={() => setChosen(artifact.rel)}>
                <span className="library-tile-picture" aria-hidden="true">
                  <Thumb artifact={artifact} />
                </span>
                <span className="library-row-title">{artifact.title}</span>
                <span className="library-row-meta">{madeIn(artifact)}</span>
              </button>
            ))}
          </div>
        ) : (
          items.map((artifact) => <ArtifactRow key={artifact.rel} artifact={artifact} chosen={artifact.rel === choice} now={now} onChoose={() => setChosen(artifact.rel)} />)
        )}
      </div>

      <div className="library-preview">
        {shown === "archived"
          ? (() => {
              const thread = threads.find((t) => t.id === choice);
              return thread ? <ArchivedPreview key={thread.id} thread={thread} connection={connection} hub={hub} saved={thread.topic === undefined ? 0 : (saved.get(`${thread.project}/${thread.topic}`) ?? 0)} now={now} onOpenThread={onOpenThread} /> : null;
            })()
          : (() => {
              const artifact = items.find((a) => a.rel === choice);
              return artifact ? <ArtifactPreview key={artifact.rel} artifact={artifact} connection={connection} now={now} onOpenThread={onOpenThread} /> : null;
            })()}
      </div>
    </div>
  );
}

/** What a row is shown by: a picture or a frame of a video when it has one, else the sign of what it holds. */
function Thumb({ artifact }: { artifact: ArtifactInfo }) {
  if (artifact.view === "image") return <img src={kbUrl(artifact.rel)} alt="" loading="lazy" />;
  if (artifact.thumb !== undefined) {
    const src = `${kbUrl(artifact.thumb)}?v=${encodeURIComponent(artifact.modified)}`;
    return /\.mp4$/i.test(artifact.thumb) ? <VideoFrame src={src} /> : <img src={src} alt="" loading="lazy" />;
  }
  return <span className="artifact-glyph">{glyphOf(artifact)}</span>;
}

export function ArtifactRow({ artifact, chosen, now, onChoose }: { artifact: ArtifactInfo; chosen: boolean; now: number; onChoose: () => void }) {
  return (
    <button type="button" role="option" aria-selected={chosen} className="library-row" title={tildePath(artifact.path)} onClick={onChoose}>
      <span className="library-row-thumb" aria-hidden="true">
        <Thumb artifact={artifact} />
      </span>
      <span className="library-row-text">
        <span className="library-row-title">{artifact.title}</span>
        {artifact.summary !== undefined && <span className="library-row-what">{artifact.summary}</span>}
        <span className="library-row-meta">
          <span className="library-row-thread">{madeIn(artifact)}</span>
          {artifact.archivedThreadId !== undefined && " (archived)"}
          {[fileName(artifact), artifact.detail, relativeTime(artifact.modified, now)].filter(Boolean).map((part) => ` · ${part}`)}
        </span>
      </span>
    </button>
  );
}

export function ArchivedRow({ thread, chosen, saved, workspace, now, onChoose }: { thread: ArchivedThread; chosen: boolean; saved: number; workspace: string | undefined; now: number; onChoose: () => void }) {
  return (
    <button type="button" role="option" aria-selected={chosen} className="library-row" onClick={onChoose}>
      <span className="library-row-thumb" aria-hidden="true">
        <span className="artifact-glyph">↺</span>
      </span>
      <span className="library-row-text">
        <span className="library-row-title">{thread.title}</span>
        {thread.said !== undefined && <span className="library-row-what library-row-said">you: {thread.said}</span>}
        <span className="library-row-meta">{[workspace ?? thread.project, relativeTime(thread.lastActive, now), saved === 0 ? "saved nothing" : `saved ${saved} ${saved === 1 ? "file" : "files"}`].join(" · ")}</span>
      </span>
    </button>
  );
}

function ArtifactPreview({ artifact, connection, now, onOpenThread }: { artifact: ArtifactInfo; connection: Connection; now: number; onOpenThread: (threadId: string) => void }) {
  const restore = useRestore(connection, onOpenThread);
  const readable = artifact.view !== "image" && artifact.view !== "video" && artifact.view !== "audio";
  return (
    <>
      <div className="library-preview-head">
        <h2>{artifact.title}</h2>
        <span className="spacer" />
        {artifact.threadId !== undefined && (
          <button type="button" className="link-button" onClick={() => onOpenThread(artifact.threadId ?? "")}>
            Open thread
          </button>
        )}
        {artifact.archivedThreadId !== undefined && (
          <button type="button" className="link-button" disabled={restore.busy} onClick={() => restore.run(artifact.archivedThreadId ?? "")}>
            Restore thread
          </button>
        )}
      </div>
      <p className="library-preview-facts">
        Made in <span className="library-row-thread">{madeIn(artifact)}</span>
        {artifact.archivedThreadId !== undefined && " (archived)"} · {relativeTime(artifact.modified, now)}
        {artifact.detail !== undefined && ` · ${artifact.detail}`} ·{" "}
        {readable ? (
          <FileLink target={{ path: artifact.path }} title="Open this file in the reader">
            {tildePath(artifact.path)}
          </FileLink>
        ) : (
          tildePath(artifact.path)
        )}
      </p>
      {restore.error !== "" && <p className="panel-note panel-error">{restore.error}</p>}
      <ArtifactBody artifact={artifact} connection={connection} />
    </>
  );
}

function ArchivedPreview({ thread, connection, hub, saved, now, onOpenThread }: { thread: ArchivedThread; connection: Connection; hub: HubState; saved: number; now: number; onOpenThread: (threadId: string) => void }) {
  const [conversation, setConversation] = useState<ArchivedConversation | null>(null);
  const [error, setError] = useState("");
  const restore = useRestore(connection, onOpenThread);
  useEffect(() => {
    let current = true;
    connection.query({ type: "archived_conversation", threadId: thread.id }).then(
      (answer) => current && setConversation(answer),
      (err: Error) => current && setError(err.message),
    );
    return () => {
      current = false;
    };
  }, [connection, thread.id]);
  const workspace = hub.workspaces.find((w) => w.id === thread.workspaceId)?.name ?? thread.project;
  return (
    <>
      <div className="library-preview-head">
        <h2>{thread.title}</h2>
        <span className="spacer" />
        <button type="button" className="btn" disabled={restore.busy} onClick={() => restore.run(thread.id)}>
          Restore and continue
        </button>
      </div>
      <p className="library-preview-facts">
        {[workspace, thread.topic ?? "no work folder", `last active ${relativeTime(thread.lastActive, now)}`, saved === 0 ? "saved nothing" : `saved ${saved} ${saved === 1 ? "file" : "files"}`, "read only"].join(" · ")}
      </p>
      {restore.error !== "" && <p className="panel-note panel-error">{restore.error}</p>}
      {error !== "" && <p className="panel-note panel-error">{error}</p>}
      {conversation === null && error === "" && <p className="reader-note">Reading the conversation…</p>}
      {conversation !== null && (
        <div className="library-conversation">
          {conversation.earlier > 0 && <p className="library-tools">{conversation.earlier} earlier steps are not shown.</p>}
          {conversation.items.length === 0 && <p className="reader-note">Nothing was said in this thread.</p>}
          {conversation.items.map((item, index) =>
            item.who === "tools" ? (
              // biome-ignore lint/suspicious/noArrayIndexKey: the conversation is read once and never reordered
              <p key={index} className="library-tools">
                Pi ran {item.count} {item.count === 1 ? "tool" : "tools"}
              </p>
            ) : (
              // biome-ignore lint/suspicious/noArrayIndexKey: as above
              <div key={index} className={`msg ${item.who === "you" ? "msg-user" : "msg-assistant"}`}>
                <span className="gutter" aria-hidden="true">
                  {item.who === "you" ? ">" : "●"}
                </span>
                <div className="body">{item.who === "you" ? item.text : <Markdown text={item.text} />}</div>
              </div>
            ),
          )}
        </div>
      )}
    </>
  );
}

/** Put an archived thread back in the sidebar, then open it. */
function useRestore(connection: Connection, onOpenThread: (threadId: string) => void): { run: (threadId: string) => void; busy: boolean; error: string } {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = (threadId: string) => {
    setBusy(true);
    setError("");
    connection.call({ kind: "restore_thread", threadId }).then(
      () => onOpenThread(threadId),
      (err: unknown) => {
        setBusy(false);
        setError(err instanceof Error ? err.message : String(err));
      },
    );
  };
  return { run, busy, error };
}
