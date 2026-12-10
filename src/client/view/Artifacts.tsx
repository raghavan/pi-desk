import { useEffect, useRef, useState } from "react";
import { ARTIFACT_CONTENT_LABEL, artifactsByContent } from "../../shared/hub.ts";
import type { ArtifactContent, ArtifactInfo, ExplainerAnswer } from "../../shared/hub.ts";
import type { Connection } from "../net/connection.ts";
import { relativeTime } from "../view-model/header.ts";
import { tildePath } from "../view-model/hub.ts";
import { FileLink, LinkedText } from "./FileLink.tsx";
import { Explainer } from "./Explainer.tsx";
import { Markdown } from "./Markdown.tsx";
import { CopyButton } from "./CopyButton.tsx";

/** The address of a knowledge base file, for an `<img>` or the explainer's sound. */
export const kbUrl = (rel: string): string => `/kb/${rel.split("/").map(encodeURIComponent).join("/")}`;

const KIND_ONE: Record<ArtifactInfo["kind"], string> = { explainer: "explainer", diagram: "diagram", problems: "problems and solutions", snapshot: "snapshot", note: "note" };
const CONTENT_GLYPH: Record<ArtifactContent, string> = { video: "▶", audio: "♪", image: "◇", page: "◱", document: "▤", code: "{ }", data: "▦" };
/** The sign an artifact is listed with: what it holds, except that a snapshot and a list of problems keep their own. */
export const glyphOf = (artifact: ArtifactInfo): string => (artifact.kind === "problems" ? "☑" : artifact.kind === "snapshot" ? "◷" : CONTENT_GLYPH[artifact.content]);
/** One word for what it is: its kind, or for a plain file that is no document, the kind of file ("mp4", "py"). */
const oneWord = (artifact: ArtifactInfo): string => (artifact.kind === "note" && artifact.content !== "document" ? (/\.([a-z0-9]+)$/i.exec(artifact.rel)?.[1]?.toLowerCase() ?? KIND_ONE.note) : KIND_ONE[artifact.kind]);

/**
 * One frame of a video, as its thumbnail: the frame a third of the way in,
 * which is past an opening title or a black first frame and still early
 * enough to be what the video is about. Only that frame is fetched.
 */
function VideoFrame({ src }: { src: string }) {
  return (
    <video
      className="artifact-frame"
      src={src}
      muted
      playsInline
      preload="metadata"
      tabIndex={-1}
      onLoadedMetadata={(event) => {
        const video = event.currentTarget;
        if (Number.isFinite(video.duration) && video.duration > 0) video.currentTime = video.duration / 3;
      }}
    />
  );
}

/** One artifact, as a card in a shelf or a grid. A picture shows itself; the rest show their kind. */
export function ArtifactCard({ artifact, onOpen, now, fresh }: { artifact: ArtifactInfo; onOpen: (artifact: ArtifactInfo) => void; now: number; fresh?: boolean }) {
  return (
    <button type="button" className={`artifact-card artifact-${artifact.kind}`} title={tildePath(artifact.path)} onClick={() => onOpen(artifact)}>
      <span className="artifact-thumb" aria-hidden="true">
        {artifact.view === "image" ? (
          <img src={kbUrl(artifact.rel)} alt="" loading="lazy" />
        ) : artifact.thumb !== undefined ? (
          <>
            {/\.mp4$/i.test(artifact.thumb) ? <VideoFrame src={`${kbUrl(artifact.thumb)}?v=${encodeURIComponent(artifact.modified)}`} /> : <img src={`${kbUrl(artifact.thumb)}?v=${encodeURIComponent(artifact.modified)}`} alt="" loading="lazy" />}
            <span className="artifact-play">▶</span>
          </>
        ) : (
          <span className="artifact-glyph">{glyphOf(artifact)}</span>
        )}
      </span>
      <span className="artifact-title">
        {fresh === true && <span className="artifact-new">new</span>}
        {artifact.title}
      </span>
      <span className="artifact-sub">
        {[oneWord(artifact), artifact.detail, relativeTime(artifact.modified, now)].filter(Boolean).join(" · ")}
      </span>
    </button>
  );
}

/** Artifacts as cards under their content types (Video, Audio, … Data), the most recently changed first within each. */
export function ArtifactsByContent({ artifacts, onOpen, now, fresh }: { artifacts: readonly ArtifactInfo[]; onOpen: (artifact: ArtifactInfo) => void; now: number; fresh?: ReadonlySet<string> }) {
  return (
    <>
      {artifactsByContent(artifacts).map((group) => (
        <section key={group.content} className="content-group" aria-label={ARTIFACT_CONTENT_LABEL[group.content]}>
          <h3 className="content-heading">
            {ARTIFACT_CONTENT_LABEL[group.content]} <span className="panel-sub">{group.artifacts.length}</span>
          </h3>
          <div className="artifact-grid">
            {group.artifacts.map((artifact) => (
              <ArtifactCard key={artifact.rel} artifact={artifact} onOpen={onOpen} now={now} fresh={fresh?.has(artifact.rel) === true} />
            ))}
          </div>
        </section>
      ))}
    </>
  );
}

/**
 * What an artifact holds, drawn by its kind: markdown as markdown, a picture
 * as a picture, an explainer in its player. Read again when the file changes
 * (`modified`), so an artifact Pi is still writing shows its latest state.
 */
export function ArtifactBody({ artifact, connection, onNarrate, narrating }: { artifact: ArtifactInfo; connection: Connection; onNarrate?: (() => void) | undefined; narrating?: boolean }) {
  const [text, setText] = useState<string | null>(null);
  const [explainer, setExplainer] = useState<ExplainerAnswer | null>(null);
  const [error, setError] = useState("");
  /** A page can also be read as what it is written in. */
  const [source, setSource] = useState(false);
  const { path, rel, view, modified } = artifact;

  useEffect(() => {
    let current = true;
    setError("");
    if (view === "markdown" || view === "text" || (view === "html" && source)) {
      connection.query({ type: "artifact", path }).then(
        (answer) => current && setText(answer.text),
        (err: Error) => current && setError(err.message),
      );
    } else if (view === "explainer") {
      connection.query({ type: "explainer", rel }).then(
        (answer) => current && setExplainer(answer),
        (err: Error) => current && setError(err.message),
      );
    }
    return () => {
      current = false; // an answer for the artifact shown before must not land on this one
    };
  }, [path, rel, view, modified, narrating, connection, source]);

  return (
    <div className="artifact-body">
      {error !== "" && <p className="panel-note panel-error">{error}</p>}
      {text !== null && (view === "markdown" || view === "text" || (view === "html" && source)) && (
        <div className="artifact-copy">
          <CopyButton text={text} label={view === "markdown" ? "Copy as Markdown" : "Copy"} />
        </div>
      )}
      {view === "image" && <img className="artifact-image" src={`${kbUrl(rel)}?v=${encodeURIComponent(modified)}`} alt={artifact.title} />}
      {/* biome-ignore lint/a11y/useMediaCaption: the file is the user's own; its captions, if any, are in it */}
      {view === "video" && <video className="explainer-video" src={`${kbUrl(rel)}?v=${encodeURIComponent(modified)}`} controls preload="metadata" />}
      {/* biome-ignore lint/a11y/useMediaCaption: the file is the user's own sound; there is no text of it to show */}
      {view === "audio" && <audio className="artifact-audio" src={`${kbUrl(rel)}?v=${encodeURIComponent(modified)}`} controls preload="metadata" />}
      {view === "markdown" && text !== null && <Markdown text={text} />}
      {view === "html" && (
        <button type="button" className="btn btn-quiet artifact-source" aria-pressed={source} onClick={() => setSource(!source)}>
          {source ? "Show the page" : "Show the source"}
        </button>
      )}
      {view === "html" && !source && <ArtifactPage src={`${kbUrl(rel)}?v=${encodeURIComponent(modified)}`} title={artifact.title} />}
      {(view === "text" || (view === "html" && source)) && text !== null && (
        <pre className="output artifact-text">
          <LinkedText text={text} />
        </pre>
      )}
      {view === "explainer" && explainer !== null && <Explainer answer={explainer} onNarrate={onNarrate} narrating={narrating === true} />}
      {error === "" && view !== "image" && view !== "video" && view !== "audio" && !(view === "html" && !source) && text === null && explainer === null && <p className="reader-note">Opening…</p>}
    </div>
  );
}

/** The width a page is laid out at when the place it is shown in is narrower: pages are written for a window, not a side panel. */
const PAGE_WIDTH = 1200;

/**
 * An `.html` artifact, drawn as the page it is. The frame is locked twice: by
 * `sandbox` here and by the headers the server sends with the file (see
 * `serveKbFile`), so the page runs its own scripts and nothing else. Where
 * there is less room than a page needs, it is laid out at full width and
 * shown smaller, the way a browser shows a page zoomed out.
 */
export function ArtifactPage({ src, title }: { src: string; title: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const measure = () => setSize({ width: element.clientWidth, height: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const scale = size === null || size.width === 0 ? 1 : Math.min(1, size.width / PAGE_WIDTH);
  return (
    <div className="artifact-page" ref={box}>
      {size !== null && (
        <iframe
          src={src}
          title={title}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          style={{ width: size.width / scale, height: size.height / scale, transform: scale === 1 ? undefined : `scale(${scale})` }}
        />
      )}
    </div>
  );
}

/** One artifact, opened over the page. */
export function ArtifactView({ artifact, connection, onClose, onOpenThread }: { artifact: ArtifactInfo; connection: Connection; onClose: () => void; onOpenThread?: ((threadId: string) => void) | undefined }) {
  return (
    <div className="quick-open" role="dialog" aria-modal="true" aria-label={artifact.title} onMouseDown={(event) => event.target === event.currentTarget && onClose()} onKeyDown={(event) => event.key === "Escape" && (event.stopPropagation(), onClose())}>
      <div className="dialog artifact-view">
        <div className="dialog-head">
          <h1>{artifact.title}</h1>
          <span className="spacer" />
          {artifact.threadId !== undefined && onOpenThread && (
            <button
              type="button"
              className="btn btn-quiet"
              onClick={() => {
                onOpenThread(artifact.threadId ?? "");
                onClose();
              }}
            >
              Open its thread
            </button>
          )}
          <button type="button" className="btn btn-quiet" autoFocus onClick={onClose}>
            Close
          </button>
        </div>
        <p className="artifact-path">
          {artifact.view === "image" || artifact.view === "video" || artifact.view === "audio" ? (
            tildePath(artifact.path)
          ) : (
            <FileLink target={{ path: artifact.path }} title="Open this file in the reader">
              {tildePath(artifact.path)}
            </FileLink>
          )}
        </p>
        <ArtifactBody key={artifact.rel} artifact={artifact} connection={connection} />
      </div>
    </div>
  );
}
