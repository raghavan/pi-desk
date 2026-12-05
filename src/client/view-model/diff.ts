/**
 * Turning a file change into rows to draw. Pure functions, no React.
 *
 * Three sources, one row format:
 *  - `parseUnifiedPatch`: the patch Pi's `edit` tool reports after it ran
 *    (exact, with real line numbers);
 *  - `previewEdits`: the `oldText`/`newText` pairs in an edit call's arguments,
 *    available before the tool runs (no line numbers yet — the tool has not
 *    looked at the file);
 *  - `newFileRows`: the content of a `write` call.
 */

export type DiffRow =
  /** Separator between two changed regions. */
  | { kind: "gap"; text: string }
  | { kind: "context" | "add" | "del"; oldLine?: number; newLine?: number; text: string };

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Parse a unified diff ("--- a / +++ b / @@ -1,5 +1,6 @@ ...").
 *
 * The line counts in each hunk header decide where the hunk ends. Going by the
 * first character alone would be wrong: a removed line whose text starts with
 * "-- " looks exactly like a "--- file" header.
 *
 * Returns `null` when the text contains no hunk, so the caller can fall back
 * to showing it as plain text.
 */
export function parseUnifiedPatch(patch: string): DiffRow[] | null {
  const lines = patch.split("\n");
  const rows: DiffRow[] = [];
  let hunks = 0;
  let oldLeft = 0;
  let newLeft = 0;
  let oldLine = 0;
  let newLine = 0;

  for (const line of lines) {
    if (oldLeft <= 0 && newLeft <= 0) {
      const header = HUNK_HEADER.exec(line);
      if (!header) continue; // file headers, blank lines between hunks, trailing newline
      oldLine = Number(header[1]);
      oldLeft = header[2] === undefined ? 1 : Number(header[2]);
      newLine = Number(header[3]);
      newLeft = header[4] === undefined ? 1 : Number(header[4]);
      if (hunks > 0) rows.push({ kind: "gap", text: "" });
      hunks++;
      continue;
    }
    const mark = line[0];
    const text = line.slice(1);
    if (mark === "+") {
      rows.push({ kind: "add", newLine: newLine++, text });
      newLeft--;
    } else if (mark === "-") {
      rows.push({ kind: "del", oldLine: oldLine++, text });
      oldLeft--;
    } else if (mark === "\\") {
      // "\ No newline at end of file" — a remark about the previous line.
    } else {
      // " " is context. An empty line is context whose leading space was
      // stripped by some tool along the way; treat it the same.
      rows.push({ kind: "context", oldLine: oldLine++, newLine: newLine++, text });
      oldLeft--;
      newLeft--;
    }
  }
  return hunks === 0 ? null : rows;
}

/** Rows for an `edit` call that has not run yet: each replacement as removed lines, then added lines. */
export function previewEdits(edits: unknown): DiffRow[] {
  if (!Array.isArray(edits)) return [];
  const rows: DiffRow[] = [];
  for (const edit of edits as unknown[]) {
    if (typeof edit !== "object" || edit === null) continue;
    const { oldText, newText } = edit as { oldText?: unknown; newText?: unknown };
    if (typeof oldText !== "string" && typeof newText !== "string") continue;
    if (rows.length > 0) rows.push({ kind: "gap", text: "" });
    if (typeof oldText === "string") for (const text of splitLines(oldText)) rows.push({ kind: "del", text });
    if (typeof newText === "string") for (const text of splitLines(newText)) rows.push({ kind: "add", text });
  }
  return rows;
}

/** Rows for a `write` call: the whole content, as the file will be. */
export function newFileRows(content: string): DiffRow[] {
  return splitLines(content).map((text, index) => ({ kind: "add", newLine: index + 1, text }));
}

export function diffStats(rows: readonly DiffRow[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const row of rows) {
    if (row.kind === "add") added++;
    else if (row.kind === "del") removed++;
  }
  return { added, removed };
}

/** Split into lines; a final newline ends the last line rather than starting an empty one. */
export function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}
