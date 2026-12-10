import { useEffect, useRef, useState } from "react";
import type { Dispatch } from "react";
import type { Connection } from "../net/connection.ts";
import type { FileAnswer, OutlineItem, ReferenceHit } from "../../shared/queries.ts";
import type { Monaco } from "../reader/monaco-setup.ts";
import type { Viewing } from "../../shared/viewing.ts";
import type { ReaderAction, ReaderState, ReaderTarget } from "../state/reader-reducer.ts";
import { chipLabel, outlineChips } from "../view-model/outline.ts";
import { displayPath, plural } from "../view-model/tool-card.ts";
import { ProposalDiff } from "./ProposalDiff.tsx";
import { MarkdownPreview } from "./MarkdownPreview.tsx";
import { HtmlPreview } from "./HtmlPreview.tsx";
import "./reader-preview.css";
import type { ProposalInfo } from "./ProposalDiff.tsx";

type Ask = Connection["query"];
type Editor = ReturnType<Monaco["editor"]["create"]>;

/**
 * What Monaco's language hooks talk to. They are registered once per page and
 * outlive any one Reader, so they reach the current connection and the current
 * "open this" function through this holder rather than through a closure.
 */
const bridge: { ask: Ask | null; open: ((target: ReaderTarget) => void) | null } = { ask: null, open: null };
let hooksRegistered = false;

function registerHooks(monaco: Monaco): void {
  if (hooksRegistered) return;
  hooksRegistered = true;
  const languages = ["typescript", "javascript"];

  monaco.languages.registerDefinitionProvider(languages, {
    async provideDefinition(model, position) {
      // Only for a real file: the two sides of a proposed change are not on disk as shown.
      if (!bridge.ask || model.uri.scheme !== "file") return [];
      const found = await bridge.ask({ type: "definition", path: model.uri.fsPath, line: position.lineNumber, column: position.column }).catch(() => []);
      return found.map((at) => ({ uri: monaco.Uri.file(at.path), range: new monaco.Range(at.line, at.column, at.endLine, at.endColumn) }));
    },
  });
  monaco.languages.registerHoverProvider(languages, {
    async provideHover(model, position) {
      if (!bridge.ask || model.uri.scheme !== "file") return null;
      const said = await bridge.ask({ type: "hover", path: model.uri.fsPath, line: position.lineNumber, column: position.column }).catch(() => null);
      return said === null ? null : { contents: [{ value: said }] };
    },
  });
  // Monaco calls this when navigation leads to a file other than the one shown.
  // A tabbed editor would open a tab; the reader swaps its one file.
  monaco.editor.registerEditorOpener({
    openCodeEditor(_source, resource, at) {
      const position = !at ? {} : "startLineNumber" in at ? { line: at.startLineNumber, column: at.startColumn } : { line: at.lineNumber, column: at.column };
      bridge.open?.({ path: resource.fsPath, ...position });
      return true;
    },
  });
}

/** What the cursor or selection of `editor` is on, in the terms a prompt carries. */
function viewingOf(editor: Editor, file: FileAnswer, outline: readonly OutlineItem[]): Viewing | null {
  const model = editor.getModel();
  const range = editor.getSelection();
  if (!model || !range) return null;
  const startLine = range.startLineNumber;
  // A selection that ends at the start of a line does not include that line.
  const endLine = range.endColumn === 1 && range.endLineNumber > startLine ? range.endLineNumber - 1 : range.endLineNumber;
  const selected = range.isEmpty() ? "" : model.getValueInRange(range);
  // The declaration that starts at or above the cursor: close enough to say where you are.
  const symbol = outline.filter((item) => item.line <= startLine).at(-1)?.name;
  return { path: file.displayPath, startLine, endLine, ...(symbol ? { symbol } : {}), ...(selected.trim() !== "" ? { selection: selected } : {}) };
}

type Loaded = { status: "loading" } | { status: "ready"; file: FileAnswer } | { status: "error"; message: string };
type References = { symbol: string; status: "loading" } | { symbol: string; status: "ready"; hits: ReferenceHit[] } | { symbol: string; status: "error"; message: string };

export interface ReaderProps {
  state: ReaderState;
  dispatch: Dispatch<ReaderAction>;
  ask: Ask;
  /** The tool call whose proposed change is being shown, looked up by its id. */
  proposalOf: (toolCallId: string) => ProposalInfo | null;
  /** The project folder, to show paths relative to it. */
  cwd: string;
  /** Changes whenever Pi may have changed files: a tool that writes finished, or a run ended. The open file is read again. */
  changeSignal?: string;
}

/** The editor's colours follow the system's light or dark scheme, also when it changes while the page is open. */
function followColourScheme(monaco: Monaco): () => void {
  const query = window.matchMedia("(prefers-color-scheme: dark)");
  const apply = () => monaco.editor.setTheme(query.matches ? "pi-desk-dark" : "pi-desk-light");
  query.addEventListener("change", apply);
  return () => query.removeEventListener("change", apply);
}

/** Shown in place of "Opening…" when the editor's code could not be fetched. Reloading fetches the page as it is now. */
export function EditorFailed({ onReload }: { onReload: () => void }) {
  return (
    <p className="reader-note reader-error" role="alert">
      The reader's editor did not load. Pi Desk was probably rebuilt while this window was open.{" "}
      <button type="button" className="link" onClick={onReload}>
        Reload the window
      </button>
    </p>
  );
}

export function Reader({ state, dispatch, ask, proposalOf, cwd, changeSignal }: ReaderProps) {
  const host = useRef<HTMLDivElement>(null);
  const editorRef = useRef<Editor | null>(null);
  /** Set while this component moves the cursor itself, so that is not mistaken for a jump made inside the editor. */
  const steering = useRef(false);
  /** Counts navigations, to tell a late answer from a current one. */
  const requests = useRef(0);
  const [monaco, setMonaco] = useState<Monaco | null>(null);
  const [editorFailed, setEditorFailed] = useState(false);
  const [loaded, setLoaded] = useState<Loaded>({ status: "loading" });
  const [preview, setPreview] = useState(false);
  const [outline, setOutline] = useState<OutlineItem[]>([]);
  const [references, setReferences] = useState<References | null>(null);
  const target = state.current;
  /** The outline and the file on screen, for the listeners created once below. */
  const outlineRef = useRef<OutlineItem[]>([]);
  const fileRef = useRef<FileAnswer | null>(null);
  /** The file whose text the editor holds. It stays the same while another file is loading or failed to load. */
  const held = useRef<FileAnswer | null>(null);
  const heldOutline = useRef<OutlineItem[]>([]);
  outlineRef.current = outline;
  fileRef.current = loaded.status === "ready" ? loaded.file : null;

  bridge.ask = ask;
  bridge.open = (to) => dispatch({ type: "open", target: to });

  // Fetch the editor code the first time a reader is shown.
  useEffect(() => {
    let alive = true;
    import("../reader/monaco-setup.ts").then(
      (module) => alive && setMonaco(module.monaco),
      // The editor's code is a file of its own, named after its contents. A build made while this page was
      // open renames it, so the page asks for a file that is gone: say so, rather than "Opening…" for ever.
      () => alive && setEditorFailed(true),
    );
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => (monaco ? followColourScheme(monaco) : undefined), [monaco]);

  // One editor for the life of the pane.
  useEffect(() => {
    if (!monaco || !host.current) return;
    registerHooks(monaco);
    const dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    const editor = monaco.editor.create(host.current, {
      model: null,
      readOnly: true,
      domReadOnly: true,
      theme: dark ? "pi-desk-dark" : "pi-desk-light",
      automaticLayout: true,
      minimap: { enabled: false },
      fontSize: 12.5,
      lineHeight: 19,
      fontFamily: 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace',
      scrollBeyondLastLine: false,
      renderLineHighlight: "line",
      stickyScroll: { enabled: true, defaultModel: "indentationModel" },
      gotoLocation: { multiple: "goto", multipleDefinitions: "goto" },
      occurrencesHighlight: "singleFile",
      folding: true,
      contextmenu: true,
    });
    editorRef.current = editor;

    let last = { line: 1, column: 1 };
    const cursor = editor.onDidChangeCursorPosition((event) => {
      const now = { line: event.position.lineNumber, column: event.position.column };
      // A move this component did not make and the user did not make by hand
      // is the editor following a definition within the same file: keep the
      // place we left, so Back returns to it.
      if (!steering.current && event.source !== "mouse" && event.source !== "keyboard" && Math.abs(now.line - last.line) > 1) {
        const path = editor.getModel()?.uri.fsPath;
        if (path) dispatch({ type: "open", target: { path, ...now } });
      } else {
        dispatch({ type: "moved", ...now });
      }
      last = now;
    });

    // Tell the rest of the app what is being looked at, so it can go with the next prompt.
    // Waits for the selection to settle: dragging fires this on every character.
    let settle: ReturnType<typeof setTimeout> | undefined;
    const selection = editor.onDidChangeCursorSelection(() => {
      clearTimeout(settle);
      settle = setTimeout(() => {
        const file = fileRef.current;
        if (file) dispatch({ type: "viewing", viewing: viewingOf(editor, file, outlineRef.current) });
      }, 120);
    });

    const findReferences = () => {
      const model = editor.getModel();
      const position = editor.getPosition();
      if (!model || !position || !bridge.ask) return;
      const symbol = model.getWordAtPosition(position)?.word ?? "this";
      setReferences({ symbol, status: "loading" });
      bridge.ask({ type: "references", path: model.uri.fsPath, line: position.lineNumber, column: position.column }).then(
        (hits) => setReferences({ symbol, status: "ready", hits }),
        (err: Error) => setReferences({ symbol, status: "error", message: err.message }),
      );
    };
    const actions = [
      editor.addAction({ id: "pi-desk.references", label: "Find References", keybindings: [monaco.KeyMod.Shift | monaco.KeyCode.F12], contextMenuGroupId: "navigation", contextMenuOrder: 2, run: findReferences }),
      editor.addAction({ id: "pi-desk.back", label: "Go Back", keybindings: [monaco.KeyMod.WinCtrl | monaco.KeyCode.Minus], run: () => dispatch({ type: "back" }) }),
      editor.addAction({ id: "pi-desk.forward", label: "Go Forward", keybindings: [monaco.KeyMod.WinCtrl | monaco.KeyMod.Shift | monaco.KeyCode.Minus], run: () => dispatch({ type: "forward" }) }),
    ];

    return () => {
      clearTimeout(settle);
      selection.dispose();
      cursor.dispose();
      for (const action of actions) action.dispose();
      editor.getModel()?.dispose();
      editor.dispose();
      editorRef.current = null;
    };
  }, [monaco, dispatch]);

  // Show the current target: load the file if it is a different one, then go to the line.
  const path = target?.path;
  const visit = state.visit;
  useEffect(() => {
    const editor = editorRef.current;
    if (!monaco || !editor || !target) return;
    if (target.proposal !== undefined) return; // a proposed change: `ProposalDiff` draws it, the file view stays as it was
    // Each navigation gets a number. An answer is used only if it belongs to
    // the latest one — the path alone would not do, because the server's
    // answer replaces a relative path with the absolute one mid-flight.
    const request = ++requests.current;
    const current = () => request === requests.current;
    const reveal = () => {
      steering.current = true;
      const line = Math.min(target.line ?? 1, editor.getModel()?.getLineCount() ?? 1);
      editor.setPosition({ lineNumber: line, column: target.column ?? 1 });
      if (target.line !== undefined) editor.revealLineInCenter(line);
      else editor.setScrollTop(0);
      editor.focus();
      steering.current = false;
    };

    const showing = editor.getModel()?.uri.fsPath;
    if (showing !== undefined && showing === target.path) {
      // The editor still holds this file. Whatever was being loaded in between (and may have failed, or
      // not arrived yet) is no longer asked for: show the file again, not "Opening…" or that error.
      if (held.current) setLoaded({ status: "ready", file: held.current });
      setOutline(heldOutline.current);
      reveal();
      return;
    }
    setLoaded({ status: "loading" });
    setOutline([]);
    setReferences(null);
    ask({ type: "file", path: target.path }).then(
      (file) => {
        if (!current()) return;
        editor.getModel()?.dispose(); // one file at a time: the previous one is let go
        // Monaco picks the language (and so the colouring) from the file name in the URI.
        editor.setModel(monaco.editor.createModel(file.text, undefined, monaco.Uri.file(file.path)));
        held.current = file;
        heldOutline.current = [];
        setLoaded({ status: "ready", file });
        dispatch({ type: "resolved", path: file.path });
        reveal();
        // Opening a file at its first line moves no cursor, so say where we are without waiting for one.
        dispatch({ type: "viewing", viewing: viewingOf(editor, file, []) });
        if (file.navigable) {
          ask({ type: "outline", path: file.path }).then(
            // Still the file on screen? (The user may have moved on while the server was thinking.)
            (items) => {
              if (editor.getModel()?.uri.fsPath !== file.path) return;
              const chips = outlineChips(items, file.text.split("\n"));
              heldOutline.current = chips;
              setOutline(chips);
              dispatch({ type: "viewing", viewing: viewingOf(editor, file, chips) }); // now with the name of the declaration
            },
            () => undefined, // no outline is not worth an error message
          );
        }
      },
      (err: Error) => current() && setLoaded({ status: "error", message: err.message }),
    );
    // `visit` changes on every navigation, including to the same place again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [monaco, path, visit]);

  // Pi may have changed the open file: read it again, and show the new text where you were. A file that did
  // not change is left alone, and so is the pane while another file is being opened.
  const lastChange = useRef(changeSignal);
  useEffect(() => {
    if (lastChange.current === changeSignal) return;
    lastChange.current = changeSignal;
    const editor = editorRef.current;
    const shown = held.current;
    if (!editor || !shown) return;
    const request = requests.current;
    ask({ type: "file", path: shown.path }).then(
      (file) => {
        const model = editor.getModel();
        if (request !== requests.current || !model || held.current !== shown || file.path !== shown.path || model.getValue() === file.text) return;
        const view = editor.saveViewState();
        steering.current = true;
        model.setValue(file.text);
        if (view) editor.restoreViewState(view);
        steering.current = false;
        held.current = file;
        setLoaded((now) => (now.status === "ready" && now.file === shown ? { status: "ready", file } : now));
      },
      () => undefined, // gone or unreadable now: what was read stays on screen until you open it again
    );
  }, [changeSignal, ask]);

  const proposal = target?.proposal !== undefined ? proposalOf(target.proposal) : null;
  const showingDiff = target?.proposal !== undefined;
  const file = !showingDiff && loaded.status === "ready" ? loaded.file : null;
  const markdown = file !== null && /\.(md|markdown)$/i.test(file.path);
  const html = file !== null && /\.html?$/i.test(file.path);
  const previewable = markdown || html;
  const showingPreview = previewable && preview;
  const goTo = (to: ReaderTarget) => {
    setPreview(false);
    dispatch({ type: "open", target: to });
  };

  return (
    <aside className="reader" aria-label="Code reader">
      <div className="reader-bar">
        <button type="button" className="icon" aria-label="Back" title="Back (⌃-)" disabled={state.back.length === 0} onClick={() => dispatch({ type: "back" })}>
          ←
        </button>
        <button type="button" className="icon" aria-label="Forward" title="Forward (⌃⇧-)" disabled={state.forward.length === 0} onClick={() => dispatch({ type: "forward" })}>
          →
        </button>
        <span className="reader-path" title={file?.path ?? path ?? ""}>
          {/* The path keeps its own left-to-right order; only the cut-off moves to the left (see the CSS). */}
          <bdi dir="ltr">{file?.displayPath ?? displayPath(path ?? "", cwd)}</bdi>
          {showingDiff && <span className="reader-mode"> · proposed change</span>}
        </span>
        {previewable && (
          <button type="button" className="link" aria-pressed={preview} title={markdown ? "Switch between Markdown preview and source" : "Switch between the page and its source"} onClick={() => setPreview((value) => !value)}>
            {preview ? "source" : "preview"}
          </button>
        )}
        {showingDiff && path && (
          <button type="button" className="link" title="Leave the diff and show the file as it is on disk" onClick={() => goTo({ path })}>
            open file
          </button>
        )}
        {file?.navigable && (
          <button type="button" className="link" title="References to the name under the cursor (⇧F12)" onClick={() => editorRef.current?.getAction("pi-desk.references")?.run()}>
            references
          </button>
        )}
        <button type="button" className="icon" aria-label="Hide reader" title="Hide (⌘\)" onClick={() => dispatch({ type: "hide" })}>
          ×
        </button>
      </div>

      {!showingDiff && outline.length > 0 && (
        <div className="reader-outline" aria-label="Outline">
          {outline.map((item, index) => (
            <button key={index} type="button" className={`chip${item.depth > 0 ? " chip-member" : ""}`} title={`${item.kind}, line ${item.line}`} onClick={() => path && goTo({ path, line: item.line, column: item.column })}>
              {chipLabel(item)}
            </button>
          ))}
        </div>
      )}

      {!showingDiff && loaded.status === "error" && <p className="reader-note reader-error">{loaded.message}</p>}
      {editorFailed && <EditorFailed onReload={() => window.location.reload()} />}
      {!editorFailed && !showingDiff && (loaded.status === "loading" || !monaco) && <p className="reader-note">Opening…</p>}
      {file && !file.navigable && !showingPreview && <p className="reader-note">No code navigation for this file type yet. Syntax colouring only.</p>}

      {showingDiff && monaco && target?.proposal !== undefined && path !== undefined && (
        proposal ? (
          <ProposalDiff key={target.proposal} monaco={monaco} path={path} callId={target.proposal} info={proposal} ask={ask} />
        ) : (
          <p className="reader-note">That tool call is no longer in this conversation.</p>
        )
      )}
      {showingPreview && file && html && <HtmlPreview text={file.text} title={file.displayPath} />}
      {showingPreview && file && markdown && (
        <div className="reader-preview" aria-label="Markdown preview">
          <MarkdownPreview text={file.text} path={file.path} ask={ask} onOpenFile={goTo} />
        </div>
      )}
      <div className="reader-code" ref={host} hidden={showingDiff || showingPreview || loaded.status === "error"} />

      {!showingDiff && references && (
        <div className="reader-refs" aria-label="References">
          <div className="reader-refs-head">
            <span>
              References to <code>{references.symbol}</code>
              {references.status === "ready" && ` · ${references.hits.length}`}
            </span>
            <button type="button" className="icon" aria-label="Close references" onClick={() => setReferences(null)}>
              ×
            </button>
          </div>
          {references.status === "loading" && <p className="reader-note">Looking…</p>}
          {references.status === "error" && <p className="reader-note reader-error">{references.message}</p>}
          {references.status === "ready" && references.hits.length === 0 && <p className="reader-note">No references found.</p>}
          {references.status === "ready" && (
            <ul>
              {references.hits.map((hit, index) => (
                <li key={index}>
                  <button type="button" onClick={() => goTo({ path: hit.path, line: hit.line, column: hit.column })}>
                    <span className="ref-where">
                      {hit.displayPath}:{hit.line}
                    </span>
                    <span className="ref-text">{hit.preview}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {references.status === "ready" && references.hits.length > 0 && (
            <p className="reader-note">
              {references.hits.length} {plural(references.hits.length, "place")} in {new Set(references.hits.map((h) => h.path)).size} {plural(new Set(references.hits.map((h) => h.path)).size, "file")}
            </p>
          )}
        </div>
      )}
    </aside>
  );
}
