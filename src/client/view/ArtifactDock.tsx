import { useCallback, useEffect, useRef, useState } from "react";
import type { ArtifactInfo, ExplainerAnswer, ThreadInfo } from "../../shared/hub.ts";
import type { Connection } from "../net/connection.ts";
import { relativeTime } from "../view-model/header.ts";
import { freshArtifacts, leadVideo } from "../view-model/hub.ts";
import { ArtifactBody, ArtifactsByContent, kbUrl } from "./Artifacts.tsx";
import { Explainer } from "./Explainer.tsx";

const PANEL_KEY = "pi-desk.artifact-panel";

/** Closed last time? Then it starts closed. Otherwise it is there whenever the thread has something to show. */
const rememberedClosed = (): boolean => {
  try {
    return localStorage.getItem(PANEL_KEY) === "closed";
  } catch {
    return false; // no storage here: shown, the default
  }
};

export interface ArtifactDockProps {
  thread: ThreadInfo;
  connection: Connection;
  /** Changes whenever the thread may have saved something: a tool finished, a run ended, a snapshot was saved. */
  signal: string;
  /** Changes when the user asks for the panel (⌘J): shown if hidden, hidden if shown. */
  toggleSignal: number;
}

/**
 * The thread's artifacts, on the right, when there is something to show:
 * laid out as the knowledge base lays them out. The lead video is first, as
 * the one large card: the newest video, which is the thread's explainer when
 * that is newest, else a plain video file (see `leadVideo`); a thread with no
 * video has no large card. Under it the rest are cards under what they
 * hold (video, audio, images and diagrams, web pages, documents, code, data).
 * A card opens its artifact in the panel, with a way back to the list.
 *
 * It is a column beside the conversation, and its left edge can be dragged.
 * Close it (× or ⌘J) and what is left is a small tab on the window's edge
 * with the count; it stays closed, in this and later sessions, until you
 * open it again or Pi saves an artifact, which brings it back showing that
 * artifact (a new video, explainer or not, shows in its place at the top of the list). A thread that has saved nothing has no panel unless you ask for
 * it.
 */
export function ArtifactDock({ thread, connection, signal, toggleSignal }: ArtifactDockProps) {
  const [artifacts, setArtifacts] = useState<ArtifactInfo[] | null>(null);
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  /** The artifact opened in the panel, by its `rel`; null is the list. */
  const [opened, setOpened] = useState<string | null>(null);
  const [explainer, setExplainer] = useState<ExplainerAnswer | null>(null);
  const [shown, setShownState] = useState<"hidden" | "open">(() => (rememberedClosed() ? "hidden" : "open"));
  /** Asked for with ⌘J: then it shows even with nothing saved, to say so. */
  const [wanted, setWanted] = useState(false);
  const setShown = useCallback((next: "hidden" | "open") => {
    setShownState(next);
    try {
      localStorage.setItem(PANEL_KEY, next === "hidden" ? "closed" : "open");
    } catch {
      // not remembered, then
    }
  }, []);
  const [narrating, setNarrating] = useState(false);
  const known = useRef<ArtifactInfo[] | null>(null);
  const panel = useRef<HTMLElement>(null);
  const drag = useRef<{ pointerId: number; x: number; width: number } | null>(null);
  const [width, setWidth] = useState<number | undefined>();
  const [resizing, setResizing] = useState(false);
  const resize = (next: number) => {
    const available = panel.current?.parentElement?.clientWidth ?? window.innerWidth;
    const max = Math.max(0, available - Math.min(384, available));
    setWidth(Math.min(max, Math.max(Math.min(280, max), next)));
  };

  // Look again whenever something may have been saved. The answer is compared with the last one: what is new comes forward.
  useEffect(() => {
    let current = true;
    const timer = setTimeout(() => {
      connection.query({ type: "explainer" }).then(
        (answer) => current && setExplainer(answer),
        () => undefined, // no explainer to show: the list stands without it
      );
      connection.query({ type: "artifacts", scope: "thread" }).then(
        (list) => {
          if (!current) return;
          const news = freshArtifacts(known.current, list);
          known.current = list;
          setArtifacts(list);
          if (news.length === 0) return;
          // A video (explainer or not) is not opened or marked: the newest one is the large card at the top of the list.
          const cards = news.filter((rel) => list.find((artifact) => artifact.rel === rel)?.content !== "video");
          setFresh((had) => new Set([...had, ...cards]));
          setOpened(news[0] === cards[0] ? (cards[0] ?? null) : null); // the list is newest first
          setShown("open");
        },
        () => undefined, // no list, no panel: the conversation is unaffected
      );
    }, 400); // a tool that writes three files in a row is one look, not three
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [connection, signal]);

  // Shown or hidden when asked (⌘J). Known by the number having changed, not by "this is not the first time":
  // React may run an effect twice for one mount, and the panel must not open by itself because of it.
  const asked = useRef(toggleSignal);
  useEffect(() => {
    if (asked.current === toggleSignal) return;
    asked.current = toggleSignal;
    setWanted(shown === "hidden");
    setShown(shown === "hidden" ? "open" : "hidden");
  }, [toggleSignal, shown, setShown]);

  const pick = (rel: string) => {
    setOpened(rel);
    setFresh((had) => {
      if (!had.has(rel)) return had;
      const next = new Set(had);
      next.delete(rel);
      return next;
    });
  };
  const narrate = () => {
    setNarrating(true);
    connection
      .call({ kind: "build_narration" })
      .catch(() => undefined) // the reason is in the banner
      .finally(() => {
        setNarrating(false);
        connection.query({ type: "explainer" }).then(setExplainer, () => undefined);
      });
  };

  const list = artifacts ?? [];
  const hasExplainer = explainer !== null && (explainer.script !== null || explainer.video !== undefined);
  // The lead video is the large card at the top: the newest video, explainer or not (see `leadVideo`).
  // An explainer leads in its own player only when it is the thread's own, which is the one `explainer` holds.
  const candidate = leadVideo(list);
  const lead = candidate?.kind === "explainer" && !hasExplainer ? leadVideo(list.filter((artifact) => artifact.kind !== "explainer")) : candidate;
  const listed = lead === undefined ? list : list.filter((artifact) => artifact.rel !== lead.rel);
  const current = opened === null ? undefined : list.find((artifact) => artifact.rel === opened);
  const now = Date.now();

  if (list.length === 0 && !wanted) return null; // nothing saved yet: no panel, and nothing on the edge either
  if (shown === "hidden") {
    if (list.length === 0) return null;
    return (
      <button type="button" className={`dock-tab${fresh.size > 0 ? " dock-tab-fresh" : ""}`} onClick={() => setShown("open")} title="Show this thread's artifacts (⌘J)" aria-label={`Show this thread's ${list.length} ${list.length === 1 ? "artifact" : "artifacts"}${fresh.size > 0 ? `, ${fresh.size} new` : ""}`}>
        <span aria-hidden="true">◂</span>
        <span className="dock-tab-count">{list.length}</span>
        <span className="dock-tab-label">artifacts</span>
        {fresh.size > 0 && <span className="dock-tab-new">{fresh.size} new</span>}
      </button>
    );
  }

  return (
    <aside ref={panel} style={width === undefined ? undefined : { width }} className="dock dock-docked" aria-label="Artifacts of this thread">
      <div
        className="dock-resize"
        role="separator"
        aria-label="Resize artifacts panel"
        aria-orientation="vertical"
        aria-valuetext={width === undefined ? "Default width" : `${Math.round(width)} pixels`}
        tabIndex={0}
        title="Drag to resize; double-click to reset"
        onDoubleClick={() => setWidth(undefined)}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { pointerId: event.pointerId, x: event.clientX, width: panel.current!.getBoundingClientRect().width };
          setResizing(true);
        }}
        onPointerMove={(event) => {
          const start = drag.current;
          if (start?.pointerId === event.pointerId) resize(start.width + start.x - event.clientX);
        }}
        onPointerUp={(event) => {
          if (drag.current?.pointerId !== event.pointerId) return;
          event.currentTarget.releasePointerCapture(event.pointerId);
          drag.current = null;
          setResizing(false);
        }}
        onLostPointerCapture={() => { drag.current = null; setResizing(false); }}
        onPointerCancel={() => { drag.current = null; setResizing(false); }}
        onKeyDown={(event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          resize((panel.current?.getBoundingClientRect().width ?? 480) + (event.key === "ArrowLeft" ? 32 : -32));
        }}
      />
      {resizing && <div className="dock-resize-shield" />}
      <div className="dock-bar">
        <div className="dock-heading">
          <h2>
            Artifacts <span className="dock-count">{list.length}</span>
          </h2>
          <p className="dock-sub">Explainers, diagrams and files Pi saved in this thread</p>
        </div>
        <span className="spacer" />
        <button type="button" className="dock-button" onClick={() => setShown("hidden")} aria-label="Hide the artifacts panel" title="Hide (⌘J)">
          ×
        </button>
      </div>
      {list.length === 0 ? (
        <p className="dock-empty">
          Nothing saved yet. Ask for an explainer or a diagram below the conversation, or save a snapshot: it appears here as it is saved.
        </p>
      ) : (
        current ? (
          <div className="dock-view" role="region" aria-label={current.title}>
            <button type="button" className="dock-back" onClick={() => setOpened(null)}>
              <span aria-hidden="true">‹</span> All artifacts
            </button>
            <h3 className="dock-view-title">{current.title}</h3>
            <p className="dock-meta">{[current.detail, `saved ${relativeTime(current.modified, now)}`].filter(Boolean).join(" · ")}</p>
            <ArtifactBody key={current.rel} artifact={current} connection={connection} onNarrate={current.threadId === thread.id ? narrate : undefined} narrating={narrating} />
          </div>
        ) : (
          <div className="dock-scroll">
            {lead?.kind === "explainer" && explainer !== null && (
              <section className="dock-hero" aria-label="Explainer">
                <Explainer answer={explainer} onNarrate={narrate} narrating={narrating} />
              </section>
            )}
            {lead !== undefined && lead.kind !== "explainer" && (
              <section className="dock-hero" aria-label={`Latest video: ${lead.title}`}>
                {/* biome-ignore lint/a11y/useMediaCaption: the file is the user's own; its captions, if any, are in it */}
                <video key={lead.rel} className="explainer-video" src={`${kbUrl(lead.rel)}?v=${encodeURIComponent(lead.modified)}`} controls preload="metadata" playsInline />
                <p className="dock-hero-caption">
                  <span className="dock-hero-title">{lead.title}</span>
                  <span className="dock-meta">latest video · saved {relativeTime(lead.modified, now)}</span>
                </p>
              </section>
            )}
            {listed.length > 0 && (
              <div className="dock-shelves">
                <ArtifactsByContent artifacts={listed} onOpen={(artifact) => pick(artifact.rel)} now={now} fresh={fresh} />
              </div>
            )}
          </div>
        )
      )}
    </aside>
  );
}
