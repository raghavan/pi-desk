import { useEffect, useMemo, useRef, useState } from "react";
import type { ArtifactInfo, HubState } from "../../shared/hub.ts";
import type { Connection } from "../net/connection.ts";
import { relativeTime } from "../view-model/header.ts";
import { SWITCHER_GROUP_LABEL, activityTone, switcherItems } from "../view-model/hub.ts";
import type { SwitcherItem } from "../view-model/hub.ts";

/**
 * "Jump anywhere" (⌘K): one box that finds threads, artifacts and workspaces.
 * Arrow keys move, Enter opens, Esc closes.
 */
export function Switcher({ hub, connection, onPick, onClose }: { hub: HubState; connection: Connection; onPick: (item: SwitcherItem) => void; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState(0);
  const [artifacts, setArtifacts] = useState<ArtifactInfo[]>([]);
  const list = useRef<HTMLDivElement>(null);

  // Artifacts are listed once, when the box opens: without them it still finds threads.
  useEffect(() => {
    connection.query({ type: "artifacts", scope: "all" }).then(setArtifacts, () => undefined);
  }, [connection]);

  const items = useMemo(() => switcherItems(hub, artifacts, query, Date.now(), relativeTime), [hub, artifacts, query]);
  useEffect(() => setChosen(0), [query]);
  useEffect(() => {
    list.current?.querySelector(".chosen")?.scrollIntoView({ block: "nearest" });
  }, [chosen]);

  const pick = (item: SwitcherItem | undefined) => {
    if (!item) return;
    onPick(item);
    onClose();
  };

  return (
    <div className="quick-open" role="dialog" aria-label="Jump anywhere" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div className="quick-open-box switcher">
        <input
          autoFocus
          value={query}
          placeholder="Jump to a thread, an artifact, a workspace…"
          aria-label="Jump to"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation(); // Esc closes this box; it must not also stop a run
              onClose();
            } else if (event.key === "ArrowDown") {
              event.preventDefault();
              setChosen((index) => Math.min(index + 1, items.length - 1));
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              setChosen((index) => Math.max(index - 1, 0));
            } else if (event.key === "Enter") {
              event.preventDefault();
              pick(items[chosen]);
            }
          }}
        />
        <div className="switcher-list" ref={list} role="listbox" aria-label="Results">
          {items.map((item, index) => (
            <div key={item.key}>
              {items[index - 1]?.kind !== item.kind && <p className="switcher-heading">{SWITCHER_GROUP_LABEL[item.kind]}</p>}
              <button type="button" role="option" aria-selected={index === chosen} className={`switcher-row${index === chosen ? " chosen" : ""}`} onMouseEnter={() => setChosen(index)} onMouseDown={(event) => event.preventDefault()} onClick={() => pick(item)}>
                {item.kind === "thread" ? <span className={`dot dot-${activityTone(item.thread.activity)}`} aria-hidden="true" /> : <span className="switcher-glyph" aria-hidden="true">{item.kind === "artifact" ? "▤" : item.kind === "workspace" ? "+" : "→"}</span>}
                <span className="switcher-text">
                  <span className="switcher-title">{item.title}</span>
                  <span className="switcher-sub">{item.sub}</span>
                </span>
              </button>
            </div>
          ))}
          {items.length === 0 && <p className="reader-note">Nothing matches.</p>}
        </div>
        <p className="switcher-hints">
          <span>↑↓ move</span>
          <span>↵ open</span>
          <span>esc close</span>
          <span className="spacer" />
          <span>⌘1 to ⌘9 jump to a thread in the sidebar</span>
        </p>
      </div>
    </div>
  );
}
