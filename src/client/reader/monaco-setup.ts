/**
 * Loads the Monaco editor (the editor component inside VS Code) with only what
 * a read-only code reader needs. This module is imported lazily, the first
 * time a file is opened, so the conversation loads without it.
 *
 * Left out on purpose: Monaco's own in-browser TypeScript, JSON, CSS and HTML
 * language services. Navigation comes from the real language server on the
 * Node side, which sees the whole project; a second, partial one in the page
 * would only disagree with it.
 */
import * as monaco from "monaco-editor/editor/editor.api.js";
import EditorWorker from "monaco-editor/editor/editor.worker.js?worker";
// Syntax colouring for the common languages. Each grammar is fetched when a file of that type is first shown.
import "monaco-editor/basic-languages/monaco.contribution.js";
// Editor features, one import each.
import "monaco-editor/features/bracketMatching/register.js";
import "monaco-editor/features/clipboard/register.js";
import "monaco-editor/features/codicon/register.js";
import "monaco-editor/features/contextmenu/register.js";
import "monaco-editor/features/diffEditor/register.js";
import "monaco-editor/features/find/register.js";
import "monaco-editor/features/folding/register.js";
import "monaco-editor/features/gotoLine/register.js";
import "monaco-editor/features/gotoSymbol/register.js";
import "monaco-editor/features/hover/register.js";
import "monaco-editor/features/links/register.js";
import "monaco-editor/features/quickOutline/register.js";
import "monaco-editor/features/smartSelect/register.js";
import "monaco-editor/features/stickyScroll/register.js";
import "monaco-editor/features/wordHighlighter/register.js";

// Monaco does some bookkeeping in a web worker. It is served by our own server, like every other script.
(globalThis as { MonacoEnvironment?: unknown }).MonacoEnvironment = { getWorker: () => new EditorWorker() };

monaco.editor.defineTheme("pi-desk-dark", {
  base: "vs-dark",
  inherit: true,
  rules: [],
  colors: { "editor.background": "#16161a", "editorGutter.background": "#16161a", "editorStickyScroll.background": "#1e1e24", "editorLineNumber.foreground": "#5f5d66" },
});
monaco.editor.defineTheme("pi-desk-light", {
  base: "vs",
  inherit: true,
  rules: [],
  colors: { "editor.background": "#faf9f6", "editorGutter.background": "#faf9f6", "editorStickyScroll.background": "#f0eee9" },
});

export { monaco };
export type Monaco = typeof monaco;
