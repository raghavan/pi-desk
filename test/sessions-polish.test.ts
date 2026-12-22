import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "../src/client/view/Markdown.tsx";
import { formatTokens, pinnedModels, searchModels, relativeTime, sessionTitle, usageSummary } from "../src/client/view-model/header.ts";
import { buildFileIndex } from "../src/client/view-model/linkify.ts";
import { AgentHost, HostError } from "../src/server/agent-host.ts";
import { parseClientMsg } from "../src/shared/protocol.ts";
import { parseQuery } from "../src/shared/queries.ts";
import { appReducer } from "../src/shared/state/app-reducer.ts";
import { asMessages, assistantMessage, ready, userMessage } from "./helpers/events.ts";
import { fakeSpawner, until } from "./helpers/fake-child.ts";
import type { Command, FakeChild } from "./helpers/fake-child.ts";

// ---- a scriptable Pi with sessions, models and stats ---------------------------------

const MODELS = [
  { provider: "openai-codex", id: "gpt-x", name: "GPT X", contextWindow: 400000 },
  { provider: "openai-codex", id: "gpt-mini", name: "GPT Mini", contextWindow: 200000 },
  { provider: "anthropic", id: "claude-z", name: "Claude Z", contextWindow: 200000 },
];
const STATS = { tokens: { input: 50000, output: 10000, cacheRead: 40000, cacheWrite: 5000, total: 105000 }, cost: 0.45, contextUsage: { tokens: 60000, contextWindow: 400000, percent: 15 } };

function makePi() {
  /** What the fake Pi currently "is": tests change it by sending commands, like the real one. */
  const pi = { sessionFile: "/sessions/a.jsonl", sessionId: "a", model: MODELS[0]!, thinking: "medium", history: { "/sessions/a.jsonl": [userMessage("first question")], "/sessions/b.jsonl": [userMessage("older question", 500), assistantMessage("older answer")] } as Record<string, unknown[]>, cancelNext: false, stats: STATS as typeof STATS | { tokens: typeof STATS.tokens; cost: number } };
  const state = () => ({ thinkingLevel: pi.thinking, isStreaming: false, isCompacting: false, steeringMode: "all", followUpMode: "one-at-a-time", sessionFile: pi.sessionFile, sessionId: pi.sessionId, autoCompactionEnabled: true, messageCount: 0, pendingMessageCount: 0, model: pi.model });
  const configure = (child: FakeChild) => {
    child.onCommand = (c: Command) => {
      switch (c.type) {
        case "get_state":
          child.announceGate();
          return child.ok(c, state());
        case "get_messages":
          return child.ok(c, { messages: pi.history[pi.sessionFile] ?? [] });
        case "get_session_stats":
          return child.ok(c, pi.stats);
        case "switch_session":
          if (pi.cancelNext) return child.ok(c, { cancelled: true });
          pi.sessionFile = String(c["sessionPath"]);
          pi.sessionId = pi.sessionFile.split("/").at(-1)!.replace(".jsonl", "");
          return child.ok(c, { cancelled: false });
        case "new_session":
          pi.sessionFile = "/sessions/new.jsonl";
          pi.sessionId = "new";
          return child.ok(c, { cancelled: false });
        case "get_available_models":
          return child.ok(c, { models: MODELS });
        case "get_available_thinking_levels":
          return child.ok(c, { levels: ["off", "low", "medium", "high"] });
        case "set_model": {
          const model = MODELS.find((m) => m.provider === c["provider"] && m.id === c["modelId"]);
          if (!model) return child.fail(c, `Model not found: ${String(c["provider"])}/${String(c["modelId"])}`);
          if (model.provider === "anthropic") return child.fail(c, "No API key for anthropic/claude-z");
          pi.model = model;
          return child.ok(c, model);
        }
        case "set_thinking_level":
          pi.thinking = String(c["level"]);
          return child.ok(c);
        case "prompt":
          child.ok(c, { disposition: "started" });
          return child.emitRecord({ type: "agent_start" });
        default:
          return child.ok(c);
      }
    };
  };
  const spawner = fakeSpawner(configure);
  const host = new AgentHost({
    projectDir: "/project",
    spawn: spawner.spawn,
    startupTimeoutMs: 200,
    gateTimeoutMs: 100,
    shutdownGraceMs: 20,
    launch: () => ({ command: "pi", args: [], env: {} }),
    listSessions: async () => [
      { path: "/sessions/b.jsonl", id: "b", modified: new Date("2026-12-01T10:00:00Z"), messageCount: 2, firstMessage: "older   question\nwith a second line " + "x".repeat(300) },
      { path: "/sessions/a.jsonl", id: "a", name: "Named", modified: new Date("2026-12-04T10:00:00Z"), messageCount: 1, firstMessage: "first question" },
    ],
  });
  return { host, pi, ...spawner };
}
const sent = (child: FakeChild) => child.received.map((c) => c.type);

describe("AgentHost: sessions", () => {
  it("lists this project's sessions newest first, marks the current one, and trims the reminder text", async () => {
    const { host } = makePi();
    await host.start();
    const list = await host.listSessions();
    expect(list.map((s) => [s.id, s.current, s.name])).toEqual([["a", true, "Named"], ["b", false, undefined]]);
    expect(list[0]!.modified).toBe("2026-12-04T10:00:00.000Z");
    expect(list[1]!.firstMessage.startsWith("older question with a second line xxx")).toBe(true);
    expect(list[1]!.firstMessage).toHaveLength(160);
    await host.stop();
  });

  it("switches to another session: Pi is told, and the conversation on screen is replaced by that session's", async () => {
    const { host, children } = makePi();
    await host.start();
    expect(host.getState().timeline.map((t) => (t.kind === "user" ? t.text : t.kind))).toEqual(["first question"]);
    await host.switchSession("/sessions/b.jsonl");
    expect(children[0]!.received.find((c) => c.type === "switch_session")).toMatchObject({ sessionPath: "/sessions/b.jsonl" });
    const s = host.getState();
    expect(s.session).toMatchObject({ sessionId: "b", sessionFile: "/sessions/b.jsonl" });
    expect(s.timeline.map((t) => t.kind)).toEqual(["user", "assistant"]);
    expect((await host.listSessions()).find((x) => x.current)?.id).toBe("b");
    await host.stop();
  });

  it("only switches to a session Pi lists for this project", async () => {
    const { host, children } = makePi();
    await host.start();
    for (const path of ["/etc/passwd", "/sessions/other-project.jsonl", "/sessions/b.jsonl/../a.jsonl", ""]) {
      await expect(host.switchSession(path), path).rejects.toThrow(/not one of this project's sessions/);
    }
    expect(sent(children[0]!)).not.toContain("switch_session");
    await host.stop();
  });

  it("does not change sessions under a running turn", async () => {
    const { host, children } = makePi();
    await host.start();
    await host.prompt("go");
    await until(() => host.getState().run.phase === "running");
    await expect(host.switchSession("/sessions/b.jsonl")).rejects.toThrow(/Pi is working/);
    await expect(host.newSession()).rejects.toBeInstanceOf(HostError);
    await expect(host.setModel("openai-codex", "gpt-mini")).rejects.toThrow(/Pi is working/);
    expect(sent(children[0]!).filter((t) => t === "switch_session" || t === "new_session" || t === "set_model")).toEqual([]);
    await host.stop();
  });

  it("reports it when Pi declines to switch, and keeps the conversation", async () => {
    const { host, pi } = makePi();
    await host.start();
    pi.cancelNext = true;
    await expect(host.switchSession("/sessions/b.jsonl")).rejects.toThrow(/did not switch/);
    expect(host.getState().session?.sessionId).toBe("a");
    await host.stop();
  });

  it("starts a new session with an empty conversation", async () => {
    const { host } = makePi();
    await host.start();
    await host.newSession();
    expect(host.getState()).toMatchObject({ timeline: [], session: { sessionId: "new" }, run: { phase: "idle" } });
    await host.stop();
  });
});

describe("AgentHost: models and usage", () => {
  it("lists the models Pi has, marks the current one, and the current model's thinking levels", async () => {
    const { host } = makePi();
    await host.start();
    const answer = await host.listModels();
    expect(answer.models.map((m) => [m.id, m.current])).toEqual([["gpt-x", true], ["gpt-mini", false], ["claude-z", false]]);
    expect(answer.thinkingLevels).toEqual(["off", "low", "medium", "high"]);
    await host.stop();
  });

  it("changes the model for the session and shows it", async () => {
    const { host } = makePi();
    await host.start();
    await host.setModel("openai-codex", "gpt-mini");
    expect(host.getState().session?.model).toEqual({ provider: "openai-codex", id: "gpt-mini", name: "GPT Mini", contextWindow: 200000 });
    await host.stop();
  });

  it("passes on Pi's refusal of a model you have no login for, and keeps the current one", async () => {
    const { host } = makePi();
    await host.start();
    await expect(host.setModel("anthropic", "claude-z")).rejects.toThrow(/No API key for anthropic/);
    await expect(host.setModel("openai-codex", "nope")).rejects.toThrow(/Model not found/);
    expect(host.getState().session?.model?.id).toBe("gpt-x");
    await host.stop();
  });

  it("sets a thinking level the model has, and refuses one it does not", async () => {
    const { host, children } = makePi();
    await host.start();
    await host.setThinkingLevel("high");
    expect(host.getState().session?.thinkingLevel).toBe("high");
    await expect(host.setThinkingLevel("max")).rejects.toThrow(/no "max" thinking level/);
    expect(children[0]!.received.filter((c) => c.type === "set_thinking_level")).toHaveLength(1);
    await host.stop();
  });

  it("asks Pi for the usage figures at start, after each model turn and when a run ends", async () => {
    const { host, children, pi } = makePi();
    await host.start();
    await until(() => host.getState().usage !== null);
    expect(host.getState().usage).toEqual({ tokens: STATS.tokens, cost: 0.45, context: { tokens: 60000, window: 400000, percent: 15 } });
    const before = sent(children[0]!).filter((t) => t === "get_session_stats").length;
    pi.stats = { ...STATS, tokens: { ...STATS.tokens, total: 200000 } };
    children[0]!.emitRecord({ type: "turn_end", message: assistantMessage("x"), toolResults: [] });
    await until(() => host.getState().usage?.tokens.total === 200000);
    children[0]!.emitRecord({ type: "agent_settled", aborted: false });
    await until(() => sent(children[0]!).filter((t) => t === "get_session_stats").length === before + 2);
    await host.stop();
  });

  it("copes with a session that has no context figures", async () => {
    const { host, pi } = makePi();
    pi.stats = { tokens: STATS.tokens, cost: 0 };
    await host.start();
    await until(() => host.getState().usage !== null);
    expect(host.getState().usage).toEqual({ tokens: STATS.tokens, cost: 0 });
    await host.stop();
  });

  it("forgets one session's figures when another is loaded", () => {
    const withUsage = appReducer(ready(), { type: "session_usage", usage: { tokens: STATS.tokens, cost: 1 } });
    expect(withUsage.usage?.cost).toBe(1);
    expect(appReducer(withUsage, { type: "history_loaded", messages: asMessages([]), isStreaming: false }).usage).toBeNull();
  });
});

describe("protocol: sessions and models", () => {
  it("accepts the four new intents and nothing sloppy", () => {
    expect(parseClientMsg('{"kind":"new_session","reqId":"c1","path":"x"}')).toEqual({ kind: "new_session", reqId: "c1" });
    expect(parseClientMsg('{"kind":"switch_session","reqId":"c1","path":"/s/a.jsonl"}')).toEqual({ kind: "switch_session", reqId: "c1", path: "/s/a.jsonl" });
    expect(parseClientMsg('{"kind":"set_model","reqId":"c1","provider":"p","modelId":"m","extra":1}')).toEqual({ kind: "set_model", reqId: "c1", provider: "p", modelId: "m" });
    expect(parseClientMsg('{"kind":"set_thinking","reqId":"c1","level":"high"}')).toEqual({ kind: "set_thinking", reqId: "c1", level: "high" });
    for (const raw of ['{"kind":"switch_session","reqId":"c1"}', '{"kind":"switch_session","reqId":"c1","path":7}', '{"kind":"set_model","reqId":"c1","provider":"p"}', '{"kind":"set_thinking","reqId":"c1","level":"HIGH; rm"}', '{"kind":"set_thinking","reqId":"c1","level":""}']) {
      expect(parseClientMsg(raw), raw).toBeNull();
    }
  });

  it("has questions for the session list and the model list", () => {
    expect(parseQuery({ type: "sessions" })).toEqual({ type: "sessions" });
    expect(parseQuery({ type: "models", path: "x" })).toEqual({ type: "models" });
  });
});

// ---- header wording ---------------------------------------------------------------------

describe("header wording", () => {
  it("formats token counts", () => {
    expect([0, 950, 1000, 12_345, 99_949, 105_000, 1_234_567].map(formatTokens)).toEqual(["0", "950", "1k", "12.3k", "99.9k", "105k", "1.2M"]);
  });

  it("summarises usage, with the breakdown for the tooltip", () => {
    const s = usageSummary({ tokens: STATS.tokens, cost: 0.45, context: { tokens: 60000, window: 400000, percent: 15 } });
    expect(s.text).toBe("context 15% · 105k tokens");
    expect(s.percent).toBe(15);
    expect(s.detail).toContain("Context window: 60k of 400k (15%)");
    expect(s.detail).toContain("50k in, 10k out, 40k read from cache, 5k written to cache");
    expect(s.detail).toContain("$0.450");
  });

  it("shows what it has: no context right after compaction, nothing before Pi has answered", () => {
    expect(usageSummary(null)).toEqual({ text: "", detail: "", percent: null });
    expect(usageSummary({ tokens: STATS.tokens, cost: 0, context: { tokens: null, window: 400000, percent: null } }).text).toBe("105k tokens");
    expect(usageSummary({ tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 }).text).toBe("");
    expect(usageSummary({ tokens: STATS.tokens, cost: 0 }).detail).not.toContain("$");
  });

  it("says how long ago in words", () => {
    const now = Date.parse("2026-12-04T12:00:00Z");
    const ago = (ms: number) => relativeTime(new Date(now - ms).toISOString(), now);
    expect([20_000, 5 * 60_000, 3 * 3_600_000, 30 * 3_600_000, 4 * 86_400_000, 40 * 86_400_000].map(ago)).toEqual(["just now", "5 min ago", "3 h ago", "yesterday", "4 days ago", "2026-10-25"]);
    expect(relativeTime("not a date", now)).toBe("");
  });

  it("titles a session by its name, else by how it began, skipping a viewing header", () => {
    expect(sessionTitle({ name: "Refactor", firstMessage: "x" })).toBe("Refactor");
    expect(sessionTitle({ firstMessage: "[Viewing src/a.ts:3 in f] What is this?" })).toBe("What is this?");
    expect(sessionTitle({ name: "  ", firstMessage: "" })).toBe("Empty session");
  });

  it("pins Auto, the newest model of each Anthropic and OpenAI line, and the newest Kimi, in a fixed order", () => {
    const m = (provider: string, id: string, current = false) => ({ provider, id, name: id, contextWindow: 1, current });
    const models = [
      m("openrouter", "moonshotai/kimi-k3"),
      m("openrouter", "moonshotai/kimi-k3.1-pro:batch"),
      m("openrouter", "moonshotai/kimi-k3.1-pro"),
      m("openrouter", "~moonshotai/kimi-latest"),
      m("openai-codex", "gpt-6.2-sol", true),
      m("openai-codex", "gpt-6.1-sol"),
      m("openai-codex", "gpt-6.3-astra"),
      m("openai-codex", "gpt-6-luna"),
      m("openai-codex", "gpt-5.6-luna"),
      m("anthropic", "claude-haiku-5-5"),
      m("anthropic", "claude-opus-4-5-20251101"),
      m("anthropic", "claude-opus-5-5"),
      m("anthropic", "claude-opus-5"),
      m("anthropic", "claude-fable-5-2"),
      m("anthropic", "claude-fable-5-1"),
      m("router", "auto"),
    ];
    const pins = (list: typeof models) => pinnedModels(list).map((g) => [g.label, g.models.map((x) => x.id)]);
    const expected = [
      ["", ["auto"]],
      ["Anthropic", ["claude-fable-5-2", "claude-opus-5-5", "claude-haiku-5-5"]],
      ["OpenAI", ["gpt-6.3-astra", "gpt-6-luna", "gpt-6.2-sol"]],
      ["Kimi \u00b7 OpenRouter", ["moonshotai/kimi-k3.1-pro"]],
    ];
    expect(pins(models)).toEqual(expected);
    // The current model does not move anything.
    expect(pins([...models].reverse().map((x) => ({ ...x, current: x.id === "claude-opus-5" })))).toEqual(expected);
    // A family Pi has no model for is left out.
    expect(pins(models.filter((x) => x.provider !== "router"))).toEqual(expected.slice(1));
  });

  it("searches every model by provider, id or name, grouped in a fixed provider order", () => {
    const m = (provider: string, id: string, name = id) => ({ provider, id, name, contextWindow: 1, current: false });
    const models = [m("openrouter", "anthropic/claude-opus-5.5"), m("zeta", "opus-clone"), m("anthropic", "claude-opus-5-5", "Claude Opus 5.5"), m("openai-codex", "gpt-6")];
    expect(searchModels(models, "")).toEqual([]);
    expect(searchModels(models, "OPUS").map((g) => [g.provider, g.models.map((x) => x.id)])).toEqual([
      ["anthropic", ["claude-opus-5-5"]],
      ["openrouter", ["anthropic/claude-opus-5.5"]],
      ["zeta", ["opus-clone"]],
    ]);
    expect(searchModels(models, "openrouter opus").map((g) => g.provider)).toEqual(["openrouter"]);
  });
});

// ---- markdown --------------------------------------------------------------------------

describe("Markdown", () => {
  const index = buildFileIndex(["src/greet.ts", "README.md"], "/p");
  const opened: unknown[] = [];
  const render = (text: string, fileIndex = index) => renderToStaticMarkup(createElement(Markdown, { text, fileIndex, onOpenFile: (t) => opened.push(t) }));

  it("draws the usual structures", () => {
    const html = render("# Title\n\nSome **bold** and *slanted* text.\n\n- one\n- two\n\n1. first\n2. second\n\n> quoted\n\n---\n\n| a | b |\n|---|---|\n| 1 | 2 |");
    expect(html).toContain("<h3>");
    expect(html).toMatch(/<strong>(<span>)?bold/);
    expect(html).toMatch(/<em>(<span>)?slanted/);
    expect(html).toMatch(/<ul><li>.*one.*<\/li><li>.*two.*<\/li><\/ul>/);
    expect(html).toMatch(/<ol start="1"><li>/);
    expect(html).toContain("<blockquote>");
    expect(html).toContain("<hr/>");
    expect(html).toMatch(/<table><thead><tr><th>.*a.*<\/th>/);
  });

  it("keeps code exactly as written, with its language", () => {
    const html = render("```ts\nconst a = 1 < 2 && b;\n  indented\n```");
    expect(html).toContain('<span class="md-lang">ts</span>');
    expect(html).toContain("<code>const a = 1 &lt; 2 &amp;&amp; b;\n  indented</code>");
  });

  it("never turns the model's text into markup", () => {
    const html = render('Hello <script>alert(1)</script> and <img src=x onerror="alert(2)">\n\n<div onclick="x()">block</div>\n\n[click](javascript:alert(3)) ![pic](http://x/y.png)');
    expect(html).not.toMatch(/<script|<img|<div onclick|href="javascript/i);
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("click"); // the link text stays, as text
    expect(html).toContain("[image: pic]");
  });

  it("links Obsidian notes in replies without enabling other Obsidian commands", () => {
    const html = render("- [**Open roadmap**](obsidian://open?vault=Notes&file=2027%20Roadmap)\n- [Create](obsidian://new?file=x)");
    expect(html).toContain('<a href="obsidian://open?vault=Notes&amp;file=2027%20Roadmap" target="_blank"');
    expect(html).not.toContain("obsidian://new");
  });

  it("links web and mail addresses but not file URLs", () => {
    const html = render("[docs](https://pi.dev/docs) and [mail](mailto:a@b.c) and [file](file:///etc/passwd)");
    expect(html).toContain('<a href="https://pi.dev/docs" target="_blank" rel="noreferrer noopener"');
    expect(html).toContain('href="mailto:a@b.c"');
    expect(html).not.toContain("file:///etc/passwd\"");
  });

  it("links a file name in backticks or in plain text when the project has that file", () => {
    const html = render("See `src/greet.ts:4` and README.md, but not `other.ts` or Node.js.");
    expect(html).toContain('<button type="button" class="filelink md-codelink" title="Open in the reader"><code>src/greet.ts:4</code></button>');
    expect(html).toContain('<button type="button" class="filelink" title="Open in the reader">README.md</button>');
    expect(html).toContain("<code>other.ts</code>");
    expect(html).not.toMatch(/filelink[^>]*>Node\.js/);
  });

  it("shows a reply that is still streaming as what it is so far", () => {
    expect(render("Here is code:\n\n```js\nconst a")).toContain("<code>const a</code>");
    expect(render("**unfinished bold")).toContain("**unfinished bold");
    expect(render("")).toBe('<div class="md"></div>');
  });

  it("works before the file list is known", () => {
    expect(render("See `src/greet.ts`.", null as never)).toContain("<code>src/greet.ts</code>");
  });
});
