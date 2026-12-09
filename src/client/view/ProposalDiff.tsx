import { useEffect, useRef, useState } from "react";
import type { GateDecision } from "../../shared/permission-wire.ts";
import type { Connection } from "../net/connection.ts";
import type { Monaco } from "../reader/monaco-setup.ts";
import { applyEdits } from "../view-model/proposal.ts";

/** What the reader needs to know about the tool call whose change it is showing. */
export interface ProposalInfo {
  toolName: string;
  args: unknown;
  /** Where the call stands. */
  phase: "asking" | "running" | "done" | "failed";
  decision?: GateDecision | undefined;
}

type Shown = { status: "loading" } | { status: "ready"; isNew: boolean } | { status: "unavailable"; reason: string };

const STATUS: Record<ProposalInfo["phase"], string> = {
  asking: "Proposed by Pi. Not applied — answer in the conversation.",
  running: "Applying…",
  done: "Applied.",
  failed: "Not applied.",
};

/**
 * A change Pi is asking to make, as a diff: the file as it is on the left of
 * each changed line, what it would become on the right.
 *
 * The "after" text is worked out here from the call's arguments by the same
 * rule Pi's edit tool uses (`applyEdits`). Nothing is written anywhere: this
 * is a preview. Once computed it stays on screen as it was, so after you
 * allow the call it reads as "this is what was applied".
 */
export function ProposalDiff({ monaco, path, callId, info, ask }: { monaco: Monaco; path: string; callId: string; info: ProposalInfo; ask: Connection["query"] }) {
  const host = useRef<HTMLDivElement>(null);
  const editorRef = useRef<ReturnType<Monaco["editor"]["createDiffEditor"]> | null>(null);
  const [shown, setShown] = useState<Shown>({ status: "loading" });
  // The arguments are fixed once the call is written; keep the first complete set.
  const args = useRef(info.args);
  if (args.current === undefined) args.current = info.args;

  // The theme is one for all of Monaco's editors; the reader follows the colour scheme, and with it this one.
  useEffect(() => {
    if (!host.current) return;
    const dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    const editor = monaco.editor.createDiffEditor(host.current, {
      readOnly: true,
      originalEditable: false,
      renderSideBySide: false, // one column: the pane is half a window wide
      theme: dark ? "pi-desk-dark" : "pi-desk-light",
      automaticLayout: true,
      minimap: { enabled: false },
      fontSize: 12.5,
      lineHeight: 19,
      fontFamily: 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace',
      scrollBeyondLastLine: false,
      hideUnchangedRegions: { enabled: true }, // fold away the parts of the file that do not change
    });
    editorRef.current = editor;
    return () => {
      const model = editor.getModel();
      editor.dispose();
      model?.original.dispose();
      model?.modified.dispose();
      editorRef.current = null;
    };
  }, [monaco]);

  useEffect(() => {
    let current = true;
    setShown({ status: "loading" });
    ask({ type: "file", path })
      .then(
        (file) => ({ text: file.text, isNew: false }),
        // A file that is not there yet is what `write` creates: its "before" is empty.
        (err: Error) => (/does not exist/.test(err.message) ? { text: "", isNew: true } : Promise.reject(err)),
      )
      .then(
        ({ text, isNew }) => {
          const editor = editorRef.current;
          if (!current || !editor) return;
          const a = (typeof args.current === "object" && args.current !== null ? args.current : {}) as { content?: unknown; edits?: unknown };
          const proposed = info.toolName === "write" ? ({ ok: true, text: typeof a.content === "string" ? a.content : "" } as const) : applyEdits(text, a.edits);
          if (!proposed.ok) return setShown({ status: "unavailable", reason: proposed.reason });
          const old = editor.getModel();
          // Their own URI schemes keep these two apart from the file's model in the reader; the path still picks the language.
          editor.setModel({
            original: monaco.editor.createModel(text, undefined, monaco.Uri.from({ scheme: "pi-desk-before", path: `/${callId}${path}` })),
            modified: monaco.editor.createModel(proposed.text, undefined, monaco.Uri.from({ scheme: "pi-desk-after", path: `/${callId}${path}` })),
          });
          old?.original.dispose();
          old?.modified.dispose();
          setShown({ status: "ready", isNew });
        },
        (err: Error) => current && setShown({ status: "unavailable", reason: err.message }),
      );
    return () => {
      current = false;
    };
    // Recomputed per call, not per status change: the preview must not move under you.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [monaco, path, callId]);

  const status = info.phase === "failed" && info.decision === "denied" ? "Denied. Not applied." : STATUS[info.phase];
  return (
    <>
      <p className={`reader-note proposal-${info.phase}`}>
        {status}
        {shown.status === "ready" && shown.isNew && " This file does not exist yet."}
      </p>
      {shown.status === "loading" && <p className="reader-note">Working out the change…</p>}
      {shown.status === "unavailable" && (
        <p className="reader-note">
          {info.phase === "done" ? "The change has been applied, so the preview can no longer be worked out. Open the file to see it." : `No preview: ${shown.reason}`}
        </p>
      )}
      <div className="reader-code" ref={host} hidden={shown.status === "unavailable"} />
    </>
  );
}
