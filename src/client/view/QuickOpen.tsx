import { useEffect, useMemo, useRef, useState } from "react";
import { rankFiles } from "../view-model/quick-open.ts";

/**
 * "Open by name" (⌘P): type part of a file's name or path, pick with the
 * arrow keys, Enter opens it in the reader. Esc closes.
 */
export function QuickOpen({ files, onPick, onClose }: { files: string[] | null; onPick: (path: string) => void; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState(0);
  const list = useRef<HTMLUListElement>(null);
  const ranked = useMemo(() => rankFiles(query, files ?? []), [query, files]);

  useEffect(() => setChosen(0), [query]);
  useEffect(() => {
    list.current?.children[chosen]?.scrollIntoView({ block: "nearest" });
  }, [chosen]);

  const pick = (path: string | undefined) => {
    if (path === undefined) return;
    onPick(path);
    onClose();
  };

  return (
    <div className="quick-open" role="dialog" aria-label="Open a file by name" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div className="quick-open-box">
        <input
          autoFocus
          value={query}
          placeholder="Open a file by name…"
          aria-label="File name"
          aria-controls="quick-open-list"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation(); // Esc here closes this box; it must not also stop a run
              onClose();
            } else if (event.key === "ArrowDown") {
              event.preventDefault();
              setChosen((index) => Math.min(index + 1, ranked.length - 1));
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              setChosen((index) => Math.max(index - 1, 0));
            } else if (event.key === "Enter") {
              event.preventDefault();
              pick(ranked[chosen]?.path);
            }
          }}
        />
        <ul id="quick-open-list" ref={list} role="listbox">
          {ranked.map((item, index) => {
            const slash = item.path.lastIndexOf("/");
            return (
              <li key={item.path} role="option" aria-selected={index === chosen} className={index === chosen ? "chosen" : ""} onMouseEnter={() => setChosen(index)} onMouseDown={(event) => event.preventDefault()} onClick={() => pick(item.path)}>
                <span className="qo-name">{item.path.slice(slash + 1)}</span>
                {slash !== -1 && <span className="qo-folder">{item.path.slice(0, slash)}</span>}
              </li>
            );
          })}
        </ul>
        {files === null && <p className="reader-note">Listing the project's files…</p>}
        {files !== null && ranked.length === 0 && <p className="reader-note">No file matches.</p>}
      </div>
    </div>
  );
}
