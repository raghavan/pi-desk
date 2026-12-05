/**
 * Which outline entries are worth a chip above the code. The language server
 * reports every named thing, including imports and locals; a file's table of
 * contents should be its declarations.
 */
import type { OutlineItem } from "../../shared/queries.ts";

const MEMBER_KINDS: ReadonlySet<string> = new Set(["method", "constructor", "function", "class", "interface", "enum"]);

export function outlineChips(items: readonly OutlineItem[], lines: readonly string[]): OutlineItem[] {
  return items.filter((item) => {
    const text = lines[item.line - 1]?.trimStart() ?? "";
    if (item.depth === 0) return !/^(import|export\s+\*|export\s+\{)\b/.test(text); // bindings made by an import are not declarations of this file
    return item.depth === 1 && MEMBER_KINDS.has(item.kind); // members of a class, not locals of a function
  });
}

/** How a chip reads: "load()" for callables, the bare name otherwise. */
export function chipLabel(item: OutlineItem): string {
  return item.kind === "function" || item.kind === "method" ? `${item.name}()` : item.kind === "constructor" ? "constructor()" : item.name;
}
