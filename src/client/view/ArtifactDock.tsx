import { useEffect, useRef, useState } from "react";
import type { ArtifactInfo, ExplainerAnswer, ThreadInfo } from "../../shared/hub.ts";
import type { Connection } from "../net/connection.ts";
import { relativeTime } from "../view-model/header.ts";
import { freshArtifacts, leadVideo, rememberOpened, spaceGoesToVideo } from "../view-model/hub.ts";
import type { OpenedArtifacts } from "../view-model/hub.ts";
import { ArtifactBody, ArtifactsByContent, kbUrl } from "./Artifacts.tsx";
import { Explainer } from "./Explainer.tsx";
import { PlacedVideo } from "./PlacedVideo.tsx";
import { StoryCard } from "./StoryCard.tsx";
import type { StoryVideo } from "./StoryCard.tsx";
import { getPref, setPref } from "../net/prefs.ts";
import { keptDockWidth } from "../view-model/video-place.ts";

/** The narrowest it is dragged to, and about what the stylesheet gives it (30rem) until it is dragged. */
const MIN_WIDTH = 280;
const DEFAULT_WIDTH = 480;
/** The width you dragged it to: the window's, the same in every thread, and kept for later sessions like the sidebar's. */
const WIDTH_KEY = "pi-desk.artifacts-width";

export interface ArtifactDockProps {
  thread: ThreadInfo;
  connection: Connection;
  /** Changes whenever the thread may have saved something: a tool finished, a run ended. */
  signal: string;
  /** Changes when the user asks for the panel (⌘J): shown if hidden, hidden if shown. */
  toggleSignal: number;
  onStatus: (status: { open: boolean; count: number; fresh: number }) => void;
  /** Whether you left the panel open: the window's choice, so another thread opens with the panel as you left it. */
  startOpen?: boolean;
  /** You opened or closed the panel (⌘J, the header's icon, ×). */
  onOpenChange?: (open: boolean) => void;
  /** The artifact each thread had open, kept by the window: come back to a thread and what you were reading is open again. */
  openedByThread?: OpenedArtifacts;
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
 * It starts closed and never opens by itself: open it from the header's artifacts icon or ⌘J,
 * close it with × or ⌘J. Open, it stays open when you change threads, until you close it. A new artifact, or an intent that asks for you, puts a dot on that icon instead.
 * A new artifact is marked as new in the list and does not replace what is open, so a video that is
 * playing keeps playing; a new video, explainer or not, shows in its place at the top of the list.
 * What you open stays open in its thread: go to another thread and back, and it is open again (until the app quits),
 * and a video you stopped in the middle is at the same place (`PlacedVideo`). The width you drag it to is the same in every thread.
 *
 * At the top is what the thread is for (`StoryCard`), on its latest video when there is one.
 */
export function ArtifactDock({ thread, connection, signal, toggleSignal, onStatus, startOpen = false, onOpenChange, openedByThread }: ArtifactDockProps) {
  const [artifacts, setArtifacts] = useState<ArtifactInfo[] | null>(null);
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  /** The artifact opened in the panel, by its `rel`; null is the list. */
  const [opened, setOpenedHere] = useState<string | null>(() => openedByThread?.get(thread.id) ?? null);
  const threadId = thread.id;
  const setOpened = (rel: string | null) => {
    setOpenedHere(rel);
    rememberOpened(openedByThread, threadId, rel);
  };
  const setOpenedRef = useRef(setOpened);
  setOpenedRef.current = setOpened;
  const [explainer, setExplainer] = useState<ExplainerAnswer | null>(null);
  const [shown, setShown] = useState<"hidden" | "open">(startOpen ? "open" : "hidden");
  /** Asked for with ⌘J: then it shows even with nothing saved, to say so. */
  const [wanted, setWanted] = useState(startOpen);
  // An intent is something to show too, so a thread that has one has the panel unless you closed it.
  const hasIntent = thread.intent !== undefined && (thread.intent.text !== "" || thread.intent.question !== undefined);
  const [narrating, setNarrating] = useState(false);
  const known = useRef<ArtifactInfo[] | null>(null);
  /** The first look has been asked for: later ones wait out a burst of writes, the first does not. */
  const looked = useRef(false);
  const panel = useRef<HTMLElement>(null);
  const drag = useRef<{ pointerId: number; x: number; width: number } | null>(null);
  const [width, setWidthHere] = useState<number | undefined>(() => keptDockWidth(getPref(WIDTH_KEY), MIN_WIDTH));
  const setWidth = (next: number | undefined) => {
    const rounded = next === undefined ? undefined : Math.round(next);
    setWidthHere(rounded);
    setPref(WIDTH_KEY, rounded === undefined ? null : String(rounded));
  };
  const [resizing, setResizing] = useState(false);
  const resize = (next: number) => {
    const available = panel.current?.parentElement?.clientWidth ?? window.innerWidth;
    const max = Math.max(0, available - Math.min(384, available));
    setWidth(Math.min(max, Math.max(Math.min(MIN_WIDTH, max), next)));
  };

  // Look again whenever something may have been saved. The answer is compared with the last one: what is new comes forward.
  useEffect(() => {
    let current = true;
    const timer = setTimeout(() => {
      looked.current = true;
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
          // Any other new artifact is only marked as new. It never replaces what you are looking at, so a video
          // you are watching keeps playing; a new video brings the list back, with that video on top.
          const cards = news.filter((rel) => list.find((artifact) => artifact.rel === rel)?.content !== "video");
          setFresh((had) => new Set([...had, ...cards]));
          if (cards.length < news.length) setOpenedRef.current(null);
        },
        () => undefined, // no list, no panel: the conversation is unaffected
      );
    }, looked.current ? 400 : 0); // a tool that writes three files in a row is one look, not three; a thread just opened is looked at at once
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
    // The same test as the one that draws the panel (below): a panel that is on screen is hidden by the first press, not the second.
    const visible = shown === "open" && ((artifacts?.length ?? 0) > 0 || wanted || hasIntent);
    setWanted(!visible);
    setShown(visible ? "hidden" : "open");
    onOpenChange?.(!visible);
  }, [toggleSignal, shown, artifacts, wanted, hasIntent, onOpenChange]);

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
  // The words go on the lead video when it is a video file. An explainer still played line by line keeps its own player
  // under them, and while an artifact is open the card is the words alone.
  const leadSrc = lead === undefined ? undefined : lead.kind === "explainer" ? explainer?.video : `${kbUrl(lead.rel)}?v=${encodeURIComponent(lead.modified)}`;
  const story: StoryVideo | undefined = lead && leadSrc !== undefined && current === undefined && (thread.intent?.text ?? "") !== "" ? { src: leadSrc, title: lead.title, detail: `saved ${relativeTime(lead.modified, now)}` } : undefined;

  const visible = shown === "open" && (list.length > 0 || wanted || hasIntent);
  useEffect(() => {
    onStatus({ open: visible, count: list.length, fresh: fresh.size });
  }, [onStatus, visible, list.length, fresh.size]);

  // Space plays or pauses the panel's video: the one playing, else the first shown. Not while a dialog is open,
  // and not where space already means something (typing, a button, a focused video).
  useEffect(() => {
    if (!visible) return;
    const onKey = (event: KeyboardEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      const landed = target === null || target === document.body ? null : { tagName: target.tagName, isContentEditable: target.isContentEditable, role: target.getAttribute("role") };
      if (!spaceGoesToVideo(event, landed)) return;
      if (document.querySelector('[role="dialog"]') !== null) return;
      const videos = [...(panel.current?.querySelectorAll<HTMLVideoElement>("video.explainer-video") ?? [])];
      const video = videos.find((v) => !v.paused && !v.ended) ?? videos[0];
      if (video === undefined) return;
      event.preventDefault();
      if (video.paused || video.ended) video.play().catch(() => undefined);
      else video.pause();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [visible]);

  if (!visible) return null;

  return (
    <aside ref={panel} style={width === undefined ? undefined : { width }} className="dock dock-docked" aria-label="Artifacts of this thread">
      <div
        className="dock-resize"
        role="separator"
        aria-label="Resize artifacts panel"
        aria-orientation="vertical"
        aria-valuemin={MIN_WIDTH}
        aria-valuenow={Math.round(width ?? DEFAULT_WIDTH)}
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
          resize((panel.current?.getBoundingClientRect().width ?? DEFAULT_WIDTH) + (event.key === "ArrowLeft" ? 32 : -32));
        }}
      />
      {resizing && <div className="dock-resize-shield" />}
      <div className="dock-bar">
        <div className="dock-heading">
          <h2>Artifacts</h2>
        </div>
        <span className="spacer" />
        <button type="button" className="dock-button" onClick={() => { setShown("hidden"); onOpenChange?.(false); }} aria-label="Hide the artifacts panel" title="Hide (⌘J)">
          ×
        </button>
      </div>
      {/* The card scrolls away with the list, but stays above an open artifact, which scrolls by itself. */}
      <div className={current ? "dock-roll dock-roll-fixed" : "dock-roll"}>
        <StoryCard key={thread.id} thread={thread} connection={connection} video={story} />
        {artifacts === null ? null : list.length === 0 ? (
          // Only once the list has come: until then (a thread just opened) the panel does not say it is empty.
          <p className="dock-empty">
            Nothing saved yet. Ask Pi in the message box for an explainer, a diagram or a summary: Pi saves it to this thread's knowledge base folder, and it appears here.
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
              {story === undefined && lead?.kind === "explainer" && explainer !== null && (
                <section className="dock-hero" aria-label="Explainer">
                  <Explainer answer={explainer} onNarrate={narrate} narrating={narrating} />
                </section>
              )}
              {story === undefined && lead !== undefined && lead.kind !== "explainer" && (
                <section className="dock-hero" aria-label={`Latest video: ${lead.title}`}>
                  <PlacedVideo key={lead.rel} className="explainer-video" src={`${kbUrl(lead.rel)}?v=${encodeURIComponent(lead.modified)}`} playsInline />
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
      </div>
    </aside>
  );
}
