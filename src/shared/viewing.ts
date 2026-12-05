/**
 * "What you are viewing", attached to a prompt.
 *
 * Pi's `prompt` command takes text, so the context travels as a short header
 * at the top of the message: one line naming the file and lines, and the
 * selected text if there is a selection. The model reads it as part of your
 * message; the app recognises the same header in the stored message and draws
 * it as a chip instead of raw text. Both directions are in this one module.
 *
 *     [Viewing src/reader.ts:18-24 in parseFeed]
 *     ````
 *     export function parseFeed(xml: string): Item[] {
 *     ````
 *
 *     What does this do with malformed XML?
 */

export interface Viewing {
  /** Relative to the project folder when inside it, so Pi can pass it straight to its tools. */
  path: string;
  startLine: number;
  endLine: number;
  /** The declaration the lines belong to, when known. */
  symbol?: string;
  /** The selected text, when there is a selection. */
  selection?: string;
}

/** Longer selections are cut: the path and lines let Pi read the rest itself. */
export const MAX_SELECTION_CHARS = 4000;
/** Four backticks, so a selection containing an ordinary ``` fence cannot end the block early. */
const FENCE = "````";
const HEADER = /^\[Viewing (.+?):(\d+)(?:-(\d+))?(?: in (.+?))?\]$/;

export function formatViewing(viewing: Viewing, message: string): string {
  const lines = viewing.endLine > viewing.startLine ? `${viewing.startLine}-${viewing.endLine}` : `${viewing.startLine}`;
  const header = `[Viewing ${viewing.path}:${lines}${viewing.symbol ? ` in ${viewing.symbol}` : ""}]`;
  const selection = viewing.selection?.replaceAll(FENCE, "```") ?? "";
  const cut = selection.length > MAX_SELECTION_CHARS ? `${selection.slice(0, MAX_SELECTION_CHARS)}\n… (selection cut here)` : selection;
  const block = cut.trim() === "" ? "" : `\n${FENCE}\n${cut.replace(/\n$/, "")}\n${FENCE}`;
  return `${header}${block}\n\n${message}`;
}

/** Split a message into its viewing header (if it has one) and the rest. Anything unexpected is plain text. */
export function parseViewing(text: string): { viewing: Viewing | null; message: string } {
  const lines = text.split("\n");
  const match = HEADER.exec(lines[0] ?? "");
  if (!match || match[1] === undefined || match[2] === undefined) return { viewing: null, message: text };
  const startLine = Number(match[2]);
  const viewing: Viewing = { path: match[1], startLine, endLine: match[3] === undefined ? startLine : Number(match[3]), ...(match[4] !== undefined ? { symbol: match[4] } : {}) };
  let next = 1;
  if (lines[1] === FENCE) {
    const close = lines.indexOf(FENCE, 2);
    if (close === -1) return { viewing: null, message: text }; // not ours after all
    viewing.selection = lines.slice(2, close).join("\n");
    next = close + 1;
  }
  if (lines[next] === "") next++;
  return { viewing, message: lines.slice(next).join("\n") };
}

/** How the chip reads: "reader.ts · parseFeed · lines 18–24". */
export function describeViewing(viewing: Viewing): string {
  const name = viewing.path.split("/").at(-1) ?? viewing.path;
  const lines = viewing.endLine > viewing.startLine ? `lines ${viewing.startLine}–${viewing.endLine}` : `line ${viewing.startLine}`;
  return [name, viewing.symbol, lines, viewing.selection ? "selection" : ""].filter(Boolean).join(" · ");
}
