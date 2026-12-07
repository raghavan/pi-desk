import { describe, expect, it, vi } from "vitest";
import type { AgentBeforeSettleEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { fallbackReason, registerModelFallback } from "../src/pi-extension/model-fallback.ts";
import { MODEL_CHANGED_STATUS, MODEL_FALLBACK_MESSAGE } from "../src/shared/model-fallback.ts";
import { appReducer } from "../src/shared/state/app-reducer.ts";
import { initialAppState } from "../src/shared/state/app-state.ts";

function setup(error = "429 rate_limit_error") {
  let handler!: (event: AgentBeforeSettleEvent, ctx: ExtensionContext) => any;
  const backup = { provider: "openai-codex", id: "gpt-6-astra" };
  const pi = { on: vi.fn((_name, fn) => { handler = fn; }), setModel: vi.fn(async () => true) };
  registerModelFallback(pi as unknown as ExtensionAPI);
  const ctx = {
    model: { provider: "anthropic", id: "claude-fable-5-2" },
    modelRegistry: { find: vi.fn(() => backup) },
    ui: { setStatus: vi.fn() },
  };
  const event = {
    type: "agent_before_settle", outcome: "error", entries: [], continue: false,
    context: { contextMessages: [{ role: "assistant", stopReason: "error", errorMessage: error }] },
  };
  return { pi, ctx, event, run: () => handler(event as unknown as AgentBeforeSettleEvent, ctx as unknown as ExtensionContext) };
}

describe("Fable backup", () => {
  it.each(["429 rate_limit_error", "529 overloaded", "503 Service unavailable", "usage limit reached"])("continues after final availability failure: %s", async (error) => {
    const t = setup(error);
    const result = await t.run();
    expect(t.pi.on).toHaveBeenCalledWith("agent_before_settle", expect.any(Function));
    expect(t.pi.setModel).toHaveBeenCalledWith({ provider: "openai-codex", id: "gpt-6-astra" });
    expect(result.continue).toBe(true);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({ type: "custom_message", customType: MODEL_FALLBACK_MESSAGE, display: true });
    expect(t.ctx.ui.setStatus).toHaveBeenCalledWith(MODEL_CHANGED_STATUS, "openai-codex/gpt-6-astra");
    t.ctx.model = { provider: "openai-codex", id: "gpt-6-astra" };
    expect(await t.run()).toBeUndefined();
    expect(t.pi.setModel).toHaveBeenCalledTimes(1);
  });

  it.each(["401 unauthorized", "403 rate limit", "400 invalid request", "context length exceeded", "prompt too long", "invalid API key", "unknown error", "aborted"])("does not hide other errors: %s", async (error) => {
    const t = setup(error);
    expect(fallbackReason(error)).toBeUndefined();
    expect(await t.run()).toBeUndefined();
    expect(t.pi.setModel).not.toHaveBeenCalled();
  });

  it("does not switch on success, cancellation, or a different selected model", async () => {
    const t = setup();
    t.event.outcome = "completed";
    expect(await t.run()).toBeUndefined();
    t.event.outcome = "aborted";
    expect(await t.run()).toBeUndefined();
    t.event.outcome = "error";
    t.ctx.model.id = "claude-sonnet-5";
    expect(await t.run()).toBeUndefined();
    expect(t.pi.setModel).not.toHaveBeenCalled();
  });

  it("does not claim a switch or continue without backup authentication", async () => {
    const t = setup();
    t.pi.setModel.mockResolvedValue(false);
    expect(await t.run()).toBeUndefined();
    expect(t.ctx.ui.setStatus).not.toHaveBeenCalled();
  });

  it("preserves earlier boundary proposals", async () => {
    const t = setup();
    const entry = { type: "custom", customType: "other", data: {} };
    (t.event.entries as unknown[]).push(entry);
    expect((await t.run()).entries[0]).toEqual(entry);
  });

  it("renders one muted notice live and after reloading history", () => {
    const message = { role: "custom" as const, customType: MODEL_FALLBACK_MESSAGE, content: "Switched to Astra 6 · Fable 5.2 rate-limited", timestamp: 123, display: true };
    const initial = initialAppState({ cwd: "/project" });
    const action = { type: "pi_event", event: { type: "message_end", message } } as const;
    const live = appReducer(initial, { type: "pi_event", event: { type: "entry_appended", entry: {
      type: "custom_message", id: "entry-1", parentId: null, timestamp: new Date(123).toISOString(),
      customType: message.customType, content: message.content, display: true,
    } } });
    expect(live.timeline).toEqual([{ kind: "notice", id: "fallback-123", level: "info", text: message.content }]);
    expect(appReducer(live, action).timeline).toEqual(live.timeline);
    expect(appReducer(initial, { type: "history_loaded", messages: [message], isStreaming: false }).timeline).toEqual(live.timeline);
  });
});
