/**
 * What was said in a thread, read from its Pi session file: for archived
 * threads, which have no Pi running to ask. Read only; nothing is written or
 * copied.
 *
 * A session file is JSON lines. Each entry names its parent, and the
 * conversation shown is the path from the last entry back to the first (an
 * earlier branch that was left is not part of it). Only your messages and
 * Pi's text are kept; Pi's tools are counted, and their output left out.
 * What Pi Desk put in front of your messages (the notes on folders, memory
 * and, in older sessions, the intent) is taken off, as the conversation view does.
 */
import { readFileSync, statSync } from "node:fs";
import { parsePromptNotes } from "../shared/folders.ts";
import type { ConversationItem } from "../shared/hub.ts";
import { isRecord } from "../shared/is-record.ts";
import { parseViewing } from "../shared/viewing.ts";

/** A session larger than this is not read. */
const MAX_SESSION_BYTES = 64 * 1024 * 1024;
/** One message is cut here. */
const MAX_TEXT_CHARS = 8000;

/** The conversation in a session file, oldest first. Throws with a message fit to show. */
export function readConversation(file: string): ConversationItem[] {
  let size: number;
  try {
    size = statSync(file).size;
  } catch {
    throw new Error("Its conversation is not on this Mac any more.");
  }
  if (size > MAX_SESSION_BYTES) throw new Error("Its conversation is too large to show here.");
  const entries = new Map<string, Record<string, unknown>>();
  let last: Record<string, unknown> | undefined;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // a line cut off while it was written
    }
    if (!isRecord(entry) || typeof entry["id"] !== "string") continue;
    entries.set(entry["id"], entry);
    last = entry;
  }
  // From the last entry back to the first: the branch the conversation is on.
  const path: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  for (let entry = last; entry !== undefined; ) {
    const id = entry["id"] as string;
    if (seen.has(id)) break; // a loop: a damaged file
    seen.add(id);
    path.push(entry);
    const parent = entry["parentId"];
    entry = typeof parent === "string" ? entries.get(parent) : undefined;
  }
  path.reverse();

  const items: ConversationItem[] = [];
  let tools = 0;
  const flushTools = () => {
    if (tools > 0) items.push({ who: "tools", count: tools });
    tools = 0;
  };
  const say = (who: "you" | "pi", text: string) => {
    const clipped = text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS)}…` : text;
    const previous = items.at(-1);
    if (previous?.who === who && who === "pi") previous.text += `\n\n${clipped}`;
    else items.push({ who, text: clipped });
  };
  for (const entry of path) {
    if (entry["type"] !== "message" || !isRecord(entry["message"])) continue;
    const message = entry["message"];
    const content = message["content"];
    const parts: unknown[] = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
    if (message["role"] === "user") {
      const text = parts.map((part) => (isRecord(part) && part["type"] === "text" && typeof part["text"] === "string" ? part["text"] : "")).join("");
      const shown = parseViewing(parsePromptNotes(text).message).message.trim();
      if (shown === "") continue;
      flushTools();
      say("you", shown);
    } else if (message["role"] === "assistant") {
      for (const part of parts) {
        if (!isRecord(part)) continue;
        if (part["type"] === "toolCall") tools++;
        else if (part["type"] === "text" && typeof part["text"] === "string" && part["text"].trim() !== "") {
          flushTools();
          say("pi", part["text"].trim());
        }
      }
    }
  }
  flushTools();
  return items;
}

/** What was said in a session: what you wrote, and whether Pi answered at all (with words or with tools). */
export interface SessionSaid {
  messages: string[];
  answered: boolean;
}

/** Kept while the file is unchanged: an archived thread's session does not change, and is searched on every key. */
const said = new Map<string, { stamp: string; value: SessionSaid }>();
const MAX_CACHED = 2000;

export function sessionSaid(file: string): SessionSaid {
  let stamp: string;
  try {
    const stat = statSync(file);
    stamp = `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return { messages: [], answered: false };
  }
  const known = said.get(file);
  if (known?.stamp === stamp) return known.value;
  let value: SessionSaid;
  try {
    const items = readConversation(file);
    value = { messages: items.flatMap((item) => (item.who === "you" ? [item.text] : [])), answered: items.some((item) => item.who !== "you") };
  } catch {
    value = { messages: [], answered: false };
  }
  if (said.size >= MAX_CACHED) said.clear();
  said.set(file, { stamp, value });
  return value;
}

/** The words of a search, lower case. */
export const searchWords = (text: string): string[] => text.toLowerCase().split(/\s+/).filter(Boolean);

/** Around the first of `words` in `text`, on one line. */
export function snippet(text: string, word: string | undefined, before = 60, after = 120): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const at = word === undefined ? -1 : flat.toLowerCase().indexOf(word);
  if (at === -1) return flat.length > before + after ? `${flat.slice(0, before + after).trimEnd()}…` : flat;
  const start = Math.max(0, at - before);
  const end = Math.min(flat.length, at + after);
  return `${start > 0 ? "…" : ""}${flat.slice(start, end).trim()}${end < flat.length ? "…" : ""}`;
}
