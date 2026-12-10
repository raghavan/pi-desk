/**
 * What is behind each figure of "Context used": the messages, files and tool
 * results the estimate was made from, largest first. Pure functions over the
 * conversation the page already has.
 *
 * Like the figures themselves these are estimates from text length (see
 * `estimateTokens`), and they are what Pi Desk can see: after a compaction
 * the window holds less of the conversation than is listed here.
 */
import { estimateTokens } from "../../shared/hub.ts";
import { isRecord } from "../../shared/is-record.ts";
import type { ModelPrices, SessionUsage, TimelineItem, ToolRun } from "../../shared/state/app-state.ts";
import { summarizeCall } from "./tool-card.ts";

export interface ContextEntry {
  key: string;
  /** What it is: a file's path, a tool's name, who said it. */
  title: string;
  /** A few words more: how often, the start of the message. */
  note: string;
  tokens: number;
}

const largestFirst = (entries: ContextEntry[]): ContextEntry[] => entries.sort((a, b) => b.tokens - a.tokens || a.title.localeCompare(b.title));
const firstLine = (text: string): string => text.trim().split("\n", 1)[0]?.slice(0, 160) ?? "";
const times = (count: number, word: string): string => `${count} ${count === 1 ? word : `${word}s`}`;

export interface ConversationSplit {
  yours: { count: number; tokens: number };
  pis: { count: number; tokens: number };
  /** Every message, the longest first. */
  messages: ContextEntry[];
}

/** The conversation by who wrote it. What Pi wrote includes the arguments of the tool calls it made. */
export function conversationSplit(timeline: readonly TimelineItem[]): ConversationSplit {
  const split: ConversationSplit = { yours: { count: 0, tokens: 0 }, pis: { count: 0, tokens: 0 }, messages: [] };
  for (const item of timeline) {
    if (item.kind === "user") {
      const tokens = estimateTokens(item.text.length);
      split.yours.count++;
      split.yours.tokens += tokens;
      split.messages.push({ key: item.id, title: "You", note: firstLine(item.text), tokens });
    } else if (item.kind === "assistant") {
      let chars = 0;
      let calls = 0;
      let said = "";
      for (const block of item.blocks) {
        if (block.type === "toolCall") {
          chars += block.argsText.length;
          calls++;
        } else {
          chars += block.text.length;
          if (block.type === "text" && said === "") said = firstLine(block.text);
        }
      }
      const tokens = estimateTokens(chars);
      split.pis.count++;
      split.pis.tokens += tokens;
      split.messages.push({ key: item.id, title: "Pi", note: said !== "" ? said : calls > 0 ? times(calls, "tool call") : "", tokens });
    }
  }
  largestFirst(split.messages);
  return split;
}

/**
 * The arguments of every tool call, by its id, as the conversation has them. A result knows its arguments only
 * while Pi Desk watched the tool run: for a conversation that was loaded again they are in the message that made the call.
 */
function callArgs(timeline: readonly TimelineItem[]): Map<string, unknown> {
  const args = new Map<string, unknown>();
  for (const item of timeline) {
    if (item.kind !== "assistant") continue;
    for (const block of item.blocks) if (block.type === "toolCall" && block.args !== undefined) args.set(block.toolCallId, block.args);
  }
  return args;
}

/** What the read tool returned, by file: a file read three times is one line with all three results in it. */
export function filesRead(tools: Readonly<Record<string, ToolRun>>, timeline: readonly TimelineItem[], cwd: string): ContextEntry[] {
  const args = callArgs(timeline);
  const files = new Map<string, { chars: number; reads: number }>();
  for (const run of Object.values(tools)) {
    if (run.name !== "read") continue;
    const target = summarizeCall(run.name, run.args ?? args.get(run.toolCallId), cwd).target || "(a file that was not named)";
    const had = files.get(target) ?? { chars: 0, reads: 0 };
    files.set(target, { chars: had.chars + run.output.length, reads: had.reads + 1 });
  }
  return largestFirst([...files].map(([path, file]) => ({ key: path, title: path, note: file.reads === 1 ? "" : `read ${file.reads} times`, tokens: estimateTokens(file.chars) })));
}

export interface ToolResults {
  /** One line for each tool: how often it ran and what its results add up to. */
  byTool: ContextEntry[];
  /** The single results, the longest first. */
  results: ContextEntry[];
}

/** What every tool but read returned. */
export function toolResults(tools: Readonly<Record<string, ToolRun>>, timeline: readonly TimelineItem[], cwd: string): ToolResults {
  const args = callArgs(timeline);
  const byTool = new Map<string, { chars: number; calls: number }>();
  const results: ContextEntry[] = [];
  for (const run of Object.values(tools)) {
    if (run.name === "read") continue;
    const had = byTool.get(run.name) ?? { chars: 0, calls: 0 };
    byTool.set(run.name, { chars: had.chars + run.output.length, calls: had.calls + 1 });
    if (run.output.length === 0) continue;
    const call = summarizeCall(run.name, run.args ?? args.get(run.toolCallId), cwd);
    results.push({ key: run.toolCallId, title: run.name, note: [call.target, call.note].filter(Boolean).join(" · ").slice(0, 200), tokens: estimateTokens(run.output.length) });
  }
  return {
    byTool: largestFirst([...byTool].map(([name, tool]) => ({ key: name, title: name, note: times(tool.calls, "call"), tokens: estimateTokens(tool.chars) }))),
    results: largestFirst(results),
  };
}

// ---- what the thread cost ------------------------------------------------------

export interface TokenSplit {
  /** Everything sent to the model: what it reused from its cache, what it saved there, and what was new. */
  sent: number;
  reused: number;
  stored: number;
  fresh: number;
  /** What the model wrote. */
  written: number;
  /** What the cache saved, in US dollars at the model's list prices. Null when there are no prices, or nothing was saved. */
  saved: number | null;
}

/**
 * Pi's four token figures, said as what they are. "Input" alone misleads: with a cache nearly everything sent
 * is counted as cache read, so input looks tiny. The saving is what the reused tokens would have cost at the
 * full input price, less the extra paid to save tokens to the cache, at the prices of the model in use now.
 */
export function tokenSplit(tokens: SessionUsage["tokens"], prices: ModelPrices | undefined): TokenSplit {
  const saved = prices ? (tokens.cacheRead * (prices.input - prices.cacheRead) - tokens.cacheWrite * (prices.cacheWrite - prices.input)) / 1_000_000 : 0;
  return { sent: tokens.input + tokens.cacheRead + tokens.cacheWrite, reused: tokens.cacheRead, stored: tokens.cacheWrite, fresh: tokens.input, written: tokens.output, saved: saved >= 0.005 ? saved : null };
}

/** "$4.71", "$0.043", "$120". Never more figures than mean something. */
export function formatDollars(amount: number): string {
  return `$${amount >= 100 ? Math.round(amount) : amount >= 1 ? amount.toFixed(2) : amount.toFixed(3)}`;
}

/** "96%", "<1%" for something that is there but rounds to nothing, ">99%" for nearly but not quite all. */
export function shareOf(part: number, whole: number): string {
  if (whole <= 0) return "";
  const percent = (part / whole) * 100;
  return `${part > 0 && percent < 1 ? "<1" : part < whole && percent >= 99.5 ? ">99" : Math.round(percent)}%`;
}

// ---- instruction files Pi came upon ----------------------------------------------

const INSTRUCTION_NAME = /^(AGENTS(\.override)?|CLAUDE)\.md$/i;

export interface InstructionRead {
  /** The whole path, for opening it. */
  path: string;
  name: string;
  /** The folder it is in. */
  from: string;
  tokens: number;
}

/**
 * The AGENTS.md and CLAUDE.md files Pi opened with its read tool in the course of the thread: instructions it
 * was not handed at the start but has seen since (a subfolder's, an added folder's). `known` are the ones it
 * was handed, which are not listed twice.
 */
export function instructionReads(tools: Readonly<Record<string, ToolRun>>, timeline: readonly TimelineItem[], cwd: string, known: readonly string[]): InstructionRead[] {
  const args = callArgs(timeline);
  const home = /^\/(?:Users|home)\/[^/]+/.exec(cwd)?.[0] ?? "";
  const found = new Map<string, InstructionRead>();
  for (const run of Object.values(tools)) {
    if (run.name !== "read" || run.output.length === 0) continue;
    const given = run.args ?? args.get(run.toolCallId);
    const raw = isRecord(given) && typeof given["path"] === "string" ? given["path"] : "";
    const name = raw.split("/").pop() ?? "";
    if (!INSTRUCTION_NAME.test(name)) continue;
    const joined = raw.startsWith("/") ? raw : raw.startsWith("~/") && home !== "" ? home + raw.slice(1) : `${cwd}/${raw}`;
    // "a/./b" and "a/x/../b" are the same file as "a/b".
    const parts: string[] = [];
    for (const part of joined.split("/")) {
      if (part === "" || part === ".") continue;
      if (part === "..") parts.pop();
      else parts.push(part);
    }
    const path = `/${parts.join("/")}`;
    if (known.includes(path)) continue;
    const tokens = Math.max(found.get(path)?.tokens ?? 0, estimateTokens(run.output.length));
    found.set(path, { path, name, from: parts[parts.length - 2] ?? "/", tokens });
  }
  return [...found.values()].sort((a, b) => a.path.localeCompare(b.path));
}
