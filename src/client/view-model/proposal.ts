/**
 * What a file would look like after an edit Pi is asking to make, so the
 * change can be shown as a diff before you answer.
 *
 * This repeats the rule of Pi's `edit` tool: each `oldText` must occur in the
 * file exactly once, the replacements must not overlap, and all are found in
 * the original text (not one after another). If the rule is not met, there is
 * no preview — and Pi's own tool would refuse the edit for the same reason.
 */

export type Proposed = { ok: true; text: string } | { ok: false; reason: string };

export function applyEdits(original: string, edits: unknown): Proposed {
  if (!Array.isArray(edits) || edits.length === 0) return { ok: false, reason: "The call has no edits." };
  const spans: Array<{ start: number; end: number; newText: string }> = [];
  for (const [index, edit] of (edits as unknown[]).entries()) {
    const { oldText, newText } = (typeof edit === "object" && edit !== null ? edit : {}) as { oldText?: unknown; newText?: unknown };
    if (typeof oldText !== "string" || typeof newText !== "string" || oldText === "") return { ok: false, reason: `Edit ${index + 1} is not a text replacement.` };
    const start = original.indexOf(oldText);
    if (start === -1) return { ok: false, reason: `The text of edit ${index + 1} is not in the file.` };
    if (original.indexOf(oldText, start + 1) !== -1) return { ok: false, reason: `The text of edit ${index + 1} occurs more than once in the file.` };
    spans.push({ start, end: start + oldText.length, newText });
  }
  spans.sort((a, b) => a.start - b.start);
  let text = "";
  let at = 0;
  for (const span of spans) {
    if (span.start < at) return { ok: false, reason: "Two edits overlap." };
    text += original.slice(at, span.start) + span.newText;
    at = span.end;
  }
  return { ok: true, text: text + original.slice(at) };
}
