import { useCallback, useEffect, useRef, useState } from "react";
import type { ArtifactInfo, ThreadInfo } from "../../shared/hub.ts";
import type { Connection } from "../net/connection.ts";
import { relativeTime } from "../view-model/header.ts";
import { freshArtifacts } from "../view-model/hub.ts";
import { ArtifactBody, GLYPH } from "./Artifacts.tsx";

/** How long the panel stays when it came up by itself and nobody touched it. */
const PEEK_MS = 12_000;
const DOCK_KEY = "pi-desk.artifact-dock";

const remembered = (): boolean => {
  try {
    return localStorage.getItem(DOCK_KEY) === "docked";
  } catch {
    return false; // no storage here: floating, the default
  }
};

export interface ArtifactDockProps {
  thread: ThreadInfo;
  connection: Connection;
  /** Changes whenever the thread may have saved something: a tool finished, a run ended, a snapshot was saved. */
  signal: string;
  /** Changes when the user asks for the panel (⌘J): shown if hidden, hidden if shown. */
  toggleSignal: number;
  onExpand: (artifact: ArtifactInfo) => void;
}

/**
 * The thread's artifacts, on the right, when there is something to show.
 *
 * It is not a fixture. It comes up by itself when Pi saves an artifact, shows
 * that artifact, and goes away again after a few seconds unless you touch it;
 * what is left is a small tab on the window's edge with the count. Two ways
 * to keep it: touch it (it stays until you close it), or dock it (it becomes
 * a column beside the conversation and stays there, in this and later
 * sessions). Undocked it floats over the conversation's right edge and takes
 * no room from it.
 */
export function ArtifactDock({ thread, connection, signal, toggleSignal, onExpand }: ArtifactDockProps) {
  const [artifacts, setArtifacts] = useState<ArtifactInfo[] | null>(null);
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState<string | null>(null);
  const [docked, setDocked] = useState(remembered);
  /** hidden: only the edge tab. peek: came up by itself, leaves by itself. open: you asked for it or touched it. */
  const [shown, setShown] = useState<"hidden" | "peek" | "open">(docked ? "open" : "hidden");
  const [narrating, setNarrating] = useState(false);
  const known = useRef<ArtifactInfo[] | null>(null);

  // Look again whenever something may have been saved. The answer is compared with the last one: what is new comes forward.
  useEffect(() => {
    let current = true;
    const timer = setTimeout(() => {
      connection.query({ type: "artifacts", scope: "thread" }).then(
        (list) => {
          if (!current) return;
          const news = freshArtifacts(known.current, list);
          known.current = list;
          setArtifacts(list);
          if (news.length === 0) return;
          setFresh((had) => new Set([...had, ...news]));
          setSelected(news[0] ?? null); // the list is newest first
          setShown((now) => (now === "hidden" ? "peek" : now));
        },
        () => undefined, // no list, no panel: the conversation is unaffected
      );
    }, 400); // a tool that writes three files in a row is one look, not three
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [connection, signal]);

  // Came up by itself and was left alone: it goes back to the edge. Docked, it stays.
  useEffect(() => {
    if (shown !== "peek" || docked) return;
    const timer = setTimeout(() => setShown("hidden"), PEEK_MS);
    return () => clearTimeout(timer);
  }, [shown, docked, selected]);

  // Shown or hidden when asked (⌘J). Known by the number having changed, not by "this is not the first time":
  // React may run an effect twice for one mount, and the panel must not open by itself because of it.
  const asked = useRef(toggleSignal);
  useEffect(() => {
    if (asked.current === toggleSignal) return;
    asked.current = toggleSignal;
    setShown((now) => (now === "hidden" ? "open" : "hidden"));
  }, [toggleSignal]);

  const dock = useCallback((next: boolean) => {
    setDocked(next);
    setShown("open");
    try {
      localStorage.setItem(DOCK_KEY, next ? "docked" : "floating");
    } catch {
      // not remembered, then
    }
  }, []);
  const keep = () => setShown((now) => (now === "peek" ? "open" : now));
  const pick = (rel: string) => {
    setSelected(rel);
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
      .finally(() => setNarrating(false));
  };

  const list = artifacts ?? [];
  const current = list.find((artifact) => artifact.rel === selected) ?? list[0];
  const now = Date.now();

  if (shown === "hidden") {
    if (list.length === 0) return null; // nothing saved yet: nothing on the edge either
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
    <aside className={`dock ${docked ? "dock-docked" : "dock-floating"}${shown === "peek" ? " dock-peek" : ""}`} aria-label="Artifacts of this thread" onPointerDown={keep} onKeyDown={keep} onFocus={keep}>
      <div className="dock-bar">
        <h2>
          ARTIFACTS <span className="dock-count">{list.length}</span>
        </h2>
        <span className="spacer" />
        <button type="button" className="dock-button" aria-pressed={docked} onClick={() => dock(!docked)} title={docked ? "Let it float: it then comes up when Pi saves something and leaves by itself" : "Dock it: it stays beside the conversation"}>
          {docked ? "Undock" : "Dock"}
        </button>
        {current && (
          <button type="button" className="dock-button" onClick={() => onExpand(current)} title="Open this artifact large">
            Expand
          </button>
        )}
        <button type="button" className="dock-button" onClick={() => setShown("hidden")} aria-label="Hide the artifacts panel" title="Hide (⌘J)">
          ×
        </button>
      </div>
      {list.length === 0 ? (
        <p className="dock-empty">
          Nothing saved yet. Ask for an explainer or a diagram below the conversation, or save a snapshot: it appears here as it is saved.
        </p>
      ) : (
        <>
          <div className="dock-strip" role="tablist" aria-label="Artifacts">
            {list.map((artifact) => (
              <button
                key={artifact.rel}
                type="button"
                role="tab"
                aria-selected={artifact.rel === current?.rel}
                className={`dock-chip${artifact.rel === current?.rel ? " current" : ""}`}
                title={`${artifact.title} · ${relativeTime(artifact.modified, now)}`}
                onClick={() => pick(artifact.rel)}
              >
                <span aria-hidden="true" className="dock-chip-glyph">
                  {GLYPH[artifact.kind]}
                </span>
                <span className="dock-chip-title">{artifact.title}</span>
                {fresh.has(artifact.rel) && <span className="dock-chip-new">new</span>}
              </button>
            ))}
          </div>
          {current && (
            <div className="dock-view" role="tabpanel" aria-label={current.title}>
              <p className="dock-meta">
                {[current.detail, `saved ${relativeTime(current.modified, now)}`].filter(Boolean).join(" · ")}
              </p>
              <ArtifactBody key={current.rel} artifact={current} connection={connection} onNarrate={current.threadId === thread.id ? narrate : undefined} narrating={narrating} />
            </div>
          )}
        </>
      )}
      {shown === "peek" && <div className="dock-timer" aria-hidden="true" />}
    </aside>
  );
}
