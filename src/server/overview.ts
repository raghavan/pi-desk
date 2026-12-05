/**
 * The figures of a thread's overview: which memory files Pi works from, and
 * an estimate of where its context window went.
 *
 * Pi reports one number, how full the context window is. The split shown
 * beside it is ours and is an estimate: text length divided by four for what
 * we can see (memory files, the conversation, tool results), and the
 * remainder called "System and tools". The page says so.
 */
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { estimateTokens } from "../shared/hub.ts";
import type { ContextPart, MemoryFile } from "../shared/hub.ts";
import type { AppState } from "../shared/state/app-state.ts";

/** In each folder Pi reads the first of these that exists (Pi 1.7.0, "Context files"). */
const CONTEXT_FILE_NAMES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];
/** The project notes a knowledge base project keeps. */
const NOTE_NAMES = ["CONTEXT.md", "DECISIONS.md", "STATUS.md"];

function contextFileIn(dir: string): string | null {
  for (const name of CONTEXT_FILE_NAMES) {
    const file = join(dir, name);
    try {
      if (statSync(file).isFile()) return file;
    } catch {
      // not this one
    }
  }
  return null;
}

const sizeOf = (file: string): number => {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
};

/**
 * The files Pi reads by itself when it starts in `cwd` (its settings folder,
 * `cwd`, and every folder above it), then the project notes in the knowledge
 * base, which Pi may read but is not handed.
 */
export function memoryFiles(cwd: string, notesDir: string | null, home: string = homedir()): MemoryFile[] {
  const files: MemoryFile[] = [];
  const agentDir = process.env["PI_CODING_AGENT_DIR"] || join(home, ".pi", "agent");
  const own = contextFileIn(agentDir);
  if (own) files.push({ path: own, name: basename(own), from: "Pi settings", how: "loaded", tokens: estimateTokens(sizeOf(own)) });
  const above: MemoryFile[] = [];
  for (let dir = cwd; ; dir = dirname(dir)) {
    const file = contextFileIn(dir);
    if (file) above.push({ path: file, name: basename(file), from: dir === home ? "home folder" : basename(dir) || "/", how: "loaded", tokens: estimateTokens(sizeOf(file)) });
    if (dirname(dir) === dir) break;
  }
  // Outermost first, the way Pi reads them; a file Pi's settings folder already gave is not read twice.
  files.push(...above.reverse().filter((file) => !files.some((had) => had.path === file.path)));
  if (notesDir !== null) {
    for (const name of NOTE_NAMES) {
      const file = join(notesDir, name);
      if (existsSync(file)) files.push({ path: file, name, from: "knowledge base", how: "available", tokens: estimateTokens(sizeOf(file)) });
    }
  }
  return files;
}

/** Split what is in the context window. `used` is Pi's own figure, when it has one. */
export function contextParts(state: AppState, memory: readonly MemoryFile[], used: number | null): ContextPart[] {
  let conversation = 0;
  for (const item of state.timeline) {
    if (item.kind === "user") conversation += item.text.length;
    else if (item.kind === "assistant") for (const block of item.blocks) conversation += block.type === "toolCall" ? block.argsText.length : block.text.length;
  }
  let filesRead = 0;
  let otherTools = 0;
  for (const run of Object.values(state.tools)) {
    if (run.name === "read") filesRead += run.output.length;
    else otherTools += run.output.length;
  }
  const loaded = memory.filter((file) => file.how === "loaded").reduce((sum, file) => sum + file.tokens, 0);
  const parts: ContextPart[] = [
    { label: "Memory files", tokens: loaded },
    { label: "Conversation", tokens: estimateTokens(conversation) },
    { label: "Files read", tokens: estimateTokens(filesRead) },
    { label: "Other tool results", tokens: estimateTokens(otherTools) },
  ];
  if (used !== null) {
    const seen = parts.reduce((sum, part) => sum + part.tokens, 0);
    // After a compaction the conversation we can see is longer than what is in the window: there is then no remainder to show.
    if (used > seen) parts.unshift({ label: "System and tools", tokens: used - seen });
    // The conversation we can see is longer than what is in the window (it was compacted, or resumed): shown in proportion, never more than Pi says is there.
    else if (seen > used && seen > 0) for (const part of parts) part.tokens = Math.round((part.tokens * used) / seen);
  }
  return parts.filter((part) => part.tokens > 0);
}

export function messageCount(state: AppState): number {
  return state.timeline.filter((item) => item.kind === "user" || item.kind === "assistant").length;
}
