import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { MODEL_CHANGED_STATUS, MODEL_FALLBACK_MESSAGE } from "../shared/model-fallback.ts";

/** Only availability failures: never hide bad credentials, invalid requests or context errors. */
export function fallbackReason(error: string): string | undefined {
  if (/\b(401|403|400|413)\b|authentication|unauthorized|invalid.api.key|context.length|prompt.too.long/i.test(error)) return;
  if (/\b429\b|rate[_ -]?limit|usage limit|quota exceeded|too many requests/i.test(error)) return "rate-limited";
  if (/\b(500|502|503|504|529)\b|overloaded|temporarily unavailable|service unavailable|internal.server.error/i.test(error)) return "temporarily unavailable";
}

/** Runs only at final settlement, after Pi's retry/recovery work; no timers or replayed tools. */
export function registerModelFallback(pi: ExtensionAPI): void {
  pi.on("agent_before_settle", async (event, ctx) => {
    if (event.outcome !== "error" || ctx.signal?.aborted) return;
    if (ctx.model?.provider !== "anthropic" || ctx.model.id !== "claude-fable-5-2") return;
    const last = event.context.contextMessages.findLast((message) => message.role === "assistant");
    if (last?.role !== "assistant" || last.stopReason !== "error") return;
    const reason = fallbackReason(last.errorMessage ?? "");
    if (!reason) return;
    const backup = ctx.modelRegistry.find("openai-codex", "gpt-6-astra");
    if (!backup) return;
    // setModel verifies authentication, persists only this session's selection,
    // and leaves the configured default untouched. Astra cannot fall back again.
    if (!(await pi.setModel(backup))) return;
    ctx.ui.setStatus(MODEL_CHANGED_STATUS, `${backup.provider}/${backup.id}`);
    return {
      entries: [...event.entries, {
        type: "custom_message",
        customType: MODEL_FALLBACK_MESSAGE,
        content: `Switched to Astra 6 · Fable 5.2 ${reason}`,
        display: true,
      }],
      continue: true,
    };
  });
}
