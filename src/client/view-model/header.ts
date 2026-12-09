/** Wording for the header: usage figures, session labels, times. Pure functions. */
import type { ModelChoice, SessionSummary } from "../../shared/queries.ts";
import type { SessionUsage } from "../../shared/state/app-state.ts";

/** 950 → "950", 12 345 → "12.3k", 1 234 567 → "1.2M". */
export function formatTokens(count: number): string {
  if (count < 1000) return String(Math.round(count));
  // From 999 500 on it would round to "1000k".
  if (count < 999_500) return `${(count / 1000).toFixed(count < 100_000 ? 1 : 0).replace(/\.0$/, "")}k`;
  return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

export interface UsageSummary {
  /** Short text for the header. Empty when there is nothing to show yet. */
  text: string;
  /** The full breakdown, for the tooltip. */
  detail: string;
  /** How full the context window is, 0 to 100, when known: the header warns as it fills. */
  percent: number | null;
}

export function usageSummary(usage: SessionUsage | null): UsageSummary {
  if (usage === null) return { text: "", detail: "", percent: null };
  const { tokens, context } = usage;
  const percent = context?.percent ?? null;
  const parts = [percent !== null ? `context ${Math.round(percent)}%` : "", tokens.total > 0 ? `${formatTokens(tokens.total)} tokens` : ""].filter(Boolean);
  const detail = [
    context ? `Context window: ${context.tokens !== null ? formatTokens(context.tokens) : "unknown"} of ${formatTokens(context.window)}${percent !== null ? ` (${Math.round(percent)}%)` : ""}` : "",
    `This session: ${formatTokens(tokens.input)} in, ${formatTokens(tokens.output)} out, ${formatTokens(tokens.cacheRead)} read from cache, ${formatTokens(tokens.cacheWrite)} written to cache`,
    usage.cost > 0 ? `At list prices: $${usage.cost.toFixed(usage.cost < 1 ? 3 : 2)}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  return { text: parts.join(" · "), detail, percent };
}

/** "just now", "5 min ago", "3 h ago", "yesterday", "4 days ago", or the date. */
export function relativeTime(iso: string, now: number): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const minutes = Math.floor((now - then) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  if (days === 1) return "yesterday";
  if (days < 14) return `${days} days ago`;
  return new Date(then).toISOString().slice(0, 10);
}

/** What a session is called in the list: its name if it has one, else how it began. */
export function sessionTitle(session: Pick<SessionSummary, "name" | "firstMessage">): string {
  // A first message may start with the "viewing" header; the question after it is the better title.
  // Leave out what the app put in front of the message: the note about added folders, then the viewing header.
  const began = session.firstMessage
    .replace(/^\[(?:Folders added to this conversation: [^\]]*|No folders are added to this conversation any more\.)\]\s*/, "")
    .replace(/^\[Viewing [^\]]*\]\s*/, "")
    .trim();
  return session.name?.trim() || began || "Empty session";
}

/**
 * Models grouped by provider, the current provider first. Pi lists every model
 * it has configured; the ones you are using belong at the top, and a model of a
 * provider you have not logged in to is refused by Pi when chosen.
 */
export function groupModels(models: readonly ModelChoice[]): Array<{ provider: string; models: ModelChoice[] }> {
  const current = models.find((m) => m.current)?.provider;
  const groups = new Map<string, ModelChoice[]>();
  for (const model of models) {
    const group = groups.get(model.provider);
    if (group) group.push(model);
    else groups.set(model.provider, [model]);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a === current ? -1 : b === current ? 1 : a.localeCompare(b)))
    .map(([provider, list]) => ({ provider, models: list.slice().sort((a, b) => a.name.localeCompare(b.name)) }));
}
