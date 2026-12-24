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
 * The short list the model menu always shows, in this order. A family whose id
 * pattern captures a line ("claude-opus-5-5" → opus, "gpt-6.3-astra" → astra)
 * shows the newest model of each line; one without shows its single newest.
 * Newest is read from the version in the id. Lines named in `lines` come in
 * that order, any other after them by name. A family Pi has no model for is
 * left out; nothing moves because of the model in use.
 */
const PINNED: ReadonlyArray<{ label: string; providers: readonly string[]; id: RegExp; lines?: readonly string[] }> = [
  { label: "", providers: ["router"], id: /^auto$/ },
  { label: "Anthropic", providers: ["anthropic"], id: /^claude-([a-z]+)-\d/, lines: ["fable", "opus", "sonnet", "haiku"] },
  { label: "OpenAI", providers: ["openai-codex", "openai"], id: /^gpt-[\d.]+(?:-([a-z]+))?$/ },
  { label: "Kimi · OpenRouter", providers: ["openrouter"], id: /^moonshotai\/kimi-/ },
];

/** Providers in the order search results list them; any other provider follows, by name. */
const PROVIDER_ORDER = ["router", "anthropic", "openai-codex", "openai", "openrouter"];

/** The numbers in a model id, for comparing versions: "gpt-6.3-astra" → [6, 3]. */
function version(id: string): number[] {
  return (id.match(/\d+/g) ?? []).map(Number);
}

function newer(a: ModelChoice, b: ModelChoice): number {
  const va = version(a.id);
  const vb = version(b.id);
  for (let i = 0; i < Math.max(va.length, vb.length); i++) {
    const d = (vb[i] ?? 0) - (va[i] ?? 0);
    if (d !== 0) return d;
  }
  // Same version: by id, last first ("kimi-k3.1-pro" before "kimi-k3.1"), so the pick never wavers.
  return b.id.localeCompare(a.id);
}

/** A release you would pick by name: not a dated snapshot, a batch or provider variant ("…:batch"), or an alias ("~…-latest"). */
function isRelease(id: string): boolean {
  return !id.startsWith("~") && !id.includes(":") && !/\d{6,}/.test(id);
}

/** The model menu's fixed short list: Auto, then the newest model of each Anthropic and OpenAI line, then the newest Kimi. */
export function pinnedModels(models: readonly ModelChoice[]): Array<{ label: string; models: ModelChoice[] }> {
  const pinned: Array<{ label: string; models: ModelChoice[] }> = [];
  for (const family of PINNED) {
    for (const provider of family.providers) {
      const newestByLine = new Map<string, ModelChoice>();
      for (const model of models.filter((m) => m.provider === provider && isRelease(m.id)).sort(newer)) {
        const match = family.id.exec(model.id);
        if (match === null) continue;
        const line = match[1] ?? "";
        if (!newestByLine.has(line)) newestByLine.set(line, model);
      }
      if (newestByLine.size === 0) continue;
      const order = family.lines ?? [];
      const rank = (line: string) => (order.includes(line) ? order.indexOf(line) : order.length);
      const lines = [...newestByLine.keys()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
      pinned.push({ label: family.label, models: lines.map((line) => newestByLine.get(line)!) });
      break;
    }
  }
  return pinned;
}

function providerRank(provider: string): number {
  const i = PROVIDER_ORDER.indexOf(provider);
  return i === -1 ? PROVIDER_ORDER.length : i;
}

/**
 * The models a search finds: each word of the query must be in the model's
 * provider, id or name. Grouped by provider in a fixed order, then by name.
 * An empty query finds nothing: the menu then shows only the short list.
 */
export function searchModels(models: readonly ModelChoice[], query: string): Array<{ provider: string; models: ModelChoice[] }> {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const found = models.filter((m) => {
    const text = `${m.provider}/${m.id} ${m.name}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
  const groups = new Map<string, ModelChoice[]>();
  for (const model of found) {
    const group = groups.get(model.provider);
    if (group) group.push(model);
    else groups.set(model.provider, [model]);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => providerRank(a) - providerRank(b) || a.localeCompare(b))
    .map(([provider, list]) => ({ provider, models: list.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)) }));
}

/** `provider/id`: how Pi's `--model` and Pi Desk's default model name a model. */
export const modelRef = (model: Pick<ModelChoice, "provider" | "id">): string => `${model.provider}/${model.id}`;

/**
 * The default model's row when the model menu's short list does not have it, so the default is always in
 * sight (it may be one you found by search). Null when there is no default, Pi does not list it, or the
 * short list already shows it.
 */
export function defaultOutsidePinned(models: readonly ModelChoice[], chosen: string | null): ModelChoice | null {
  if (chosen === null) return null;
  const model = models.find((m) => modelRef(m) === chosen);
  if (model === undefined) return null;
  return pinnedModels(models).some((group) => group.models.includes(model)) ? null : model;
}
