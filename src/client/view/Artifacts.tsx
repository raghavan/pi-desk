import { useEffect, useState } from "react";
import type { ArtifactInfo, ExplainerAnswer } from "../../shared/hub.ts";
import type { Connection } from "../net/connection.ts";
import { relativeTime } from "../view-model/header.ts";
import { tildePath } from "../view-model/hub.ts";
import { Explainer } from "./Explainer.tsx";
import { Markdown } from "./Markdown.tsx";

/** The address of a knowledge base file, for an `<img>` or the explainer's sound. */
export const kbUrl = (rel: string): string => `/kb/${rel.split("/").map(encodeURIComponent).join("/")}`;

const KIND_ONE: Record<ArtifactInfo["kind"], string> = { explainer: "explainer", diagram: "diagram", problems: "problems and solutions", snapshot: "snapshot", note: "note" };
export const GLYPH: Record<ArtifactInfo["kind"], string> = { explainer: "▶", diagram: "◇", problems: "☑", snapshot: "◷", note: "▤" };
const noop = () => undefined;

/** One artifact, as a card in a shelf or a grid. A picture shows itself; the rest show their kind. */
export function ArtifactCard({ artifact, onOpen, now }: { artifact: ArtifactInfo; onOpen: (artifact: ArtifactInfo) => void; now: number }) {
  return (
    <button type="button" className={`artifact-card artifact-${artifact.kind}`} title={tildePath(artifact.path)} onClick={() => onOpen(artifact)}>
      <span className="artifact-thumb" aria-hidden="true">
        {artifact.view === "image" ? <img src={kbUrl(artifact.rel)} alt="" loading="lazy" /> : <span className="artifact-glyph">{GLYPH[artifact.kind]}</span>}
      </span>
      <span className="artifact-title">{artifact.title}</span>
      <span className="artifact-sub">
        {[KIND_ONE[artifact.kind], artifact.detail, relativeTime(artifact.modified, now)].filter(Boolean).join(" · ")}
      </span>
    </button>
  );
}

/** One artifact, opened over the page: markdown as markdown, a picture as a picture, an explainer in its player. */
/**
 * What an artifact holds, drawn by its kind: markdown as markdown, a picture
 * as a picture, an explainer in its player. Read again when the file changes
 * (`modified`), so an artifact Pi is still writing shows its latest state.
 */
export function ArtifactBody({ artifact, connection, onNarrate, narrating }: { artifact: ArtifactInfo; connection: Connection; onNarrate?: (() => void) | undefined; narrating?: boolean }) {
  const [text, setText] = useState<string | null>(null);
  const [explainer, setExplainer] = useState<ExplainerAnswer | null>(null);
  const [error, setError] = useState("");
  const { path, rel, view, modified } = artifact;

  useEffect(() => {
    let current = true;
    setError("");
    if (view === "markdown" || view === "text") {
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
  }, [path, rel, view, modified, narrating, connection]);

  return (
    <div className="artifact-body">
      {error !== "" && <p className="panel-note panel-error">{error}</p>}
      {view === "image" && <img className="artifact-image" src={`${kbUrl(rel)}?v=${encodeURIComponent(modified)}`} alt={artifact.title} />}
      {view === "markdown" && text !== null && <Markdown text={text} fileIndex={null} onOpenFile={noop} />}
      {view === "text" && text !== null && <pre className="output artifact-text">{text}</pre>}
      {view === "explainer" && explainer !== null && <Explainer answer={explainer} onNarrate={onNarrate} narrating={narrating === true} />}
      {error === "" && view !== "image" && text === null && explainer === null && <p className="reader-note">Opening…</p>}
    </div>
  );
}

/** One artifact, opened over the page. */
export function ArtifactView({ artifact, connection, onClose, onOpenThread }: { artifact: ArtifactInfo; connection: Connection; onClose: () => void; onOpenThread?: ((threadId: string) => void) | undefined }) {
  return (
    <div className="quick-open" role="dialog" aria-label={artifact.title} onMouseDown={(event) => event.target === event.currentTarget && onClose()} onKeyDown={(event) => event.key === "Escape" && (event.stopPropagation(), onClose())}>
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
        <p className="artifact-path">{tildePath(artifact.path)}</p>
        <ArtifactBody key={artifact.rel} artifact={artifact} connection={connection} />
      </div>
    </div>
  );
}
