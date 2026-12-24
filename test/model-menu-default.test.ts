import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ModelMenuView } from "../src/client/view/Header.tsx";
import type { ModelMenuViewProps } from "../src/client/view/Header.tsx";
import type { ModelChoice } from "../src/shared/queries.ts";

const model = (provider: string, id: string, name: string, current = false): ModelChoice => ({ provider, id, name, contextWindow: 200_000, current });
const MODELS = [model("anthropic", "claude-opus-5-5", "Claude Opus 5.5", true), model("anthropic", "claude-sonnet-5", "Claude Sonnet 5"), model("groq", "llama-9", "Llama 9")];
const noop = () => undefined;
const render = (props: Partial<ModelMenuViewProps>) =>
  renderToStaticMarkup(
    createElement(ModelMenuView, {
      answer: { models: MODELS, thinkingLevels: ["off", "high"] },
      error: "",
      standard: { model: "anthropic/claude-opus-5-5", fromEnv: false },
      busy: false,
      thinkingLevel: "off",
      query: "",
      onQuery: noop,
      onChoose: noop,
      onDefault: noop,
      onThinking: noop,
      ...props,
    }),
  );

describe("the model menu sets the default model for new threads", () => {
  it("tags the default and offers every other model, in the short list and in search results", () => {
    const html = render({});
    expect(html.match(/class="default-tag on"[^>]*>default</g)).toHaveLength(1);
    expect(html).toContain(">make default<");
    const searched = render({ query: "llama" });
    expect(searched).toContain("Llama 9");
    expect(searched).toContain(">make default<");
  });

  it("keeps a default found by search in sight above the short list", () => {
    const html = render({ standard: { model: "groq/llama-9", fromEnv: false } });
    expect(html).toContain("Default for new threads");
    expect(html.indexOf("Llama 9")).toBeLessThan(html.indexOf("Claude Opus 5.5"));
  });

  it("offers no change while PI_DESK_DEFAULT_MODEL sets it, and none before the default is known", () => {
    const locked = render({ standard: { model: "anthropic/claude-opus-5-5", fromEnv: true } });
    expect(locked).not.toContain("make default");
    expect(locked).toContain("set by PI_DESK_DEFAULT_MODEL");
    expect(render({ standard: null })).not.toContain("default-tag");
  });

  it("can still make a model the default while Pi works, though not switch this thread", () => {
    const html = render({ busy: true });
    expect(html).toContain(">make default<");
    expect(html).toContain("Stop it to change the model");
  });
});
