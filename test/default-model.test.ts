import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultOutsidePinned } from "../src/client/view-model/header.ts";
import { buildPiLaunch, defaultModelSetting, findDefaultModel, writeDefaultModel } from "../src/server/pi-launch.ts";
import { parseClientMsg } from "../src/shared/protocol.ts";
import type { ModelChoice } from "../src/shared/queries.ts";

const modelArg = (args: string[]): string | undefined => {
  const at = args.indexOf("--model");
  return at === -1 ? undefined : args[at + 1];
};

describe("default model", () => {
  afterEach(() => {
    delete process.env["PI_DESK_DEFAULT_MODEL"];
  });

  it("reads defaultModel from settings.json, the environment winning", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-desk-model-"));
    expect(findDefaultModel(dir)).toBeUndefined();
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultModel: "anthropic/claude-opus-5-5" }));
    expect(findDefaultModel(dir)).toBe("anthropic/claude-opus-5-5");
    process.env["PI_DESK_DEFAULT_MODEL"] = "openai-codex/gpt-6-astra";
    expect(findDefaultModel(dir)).toBe("openai-codex/gpt-6-astra");
  });

  it("starts new sessions on it and leaves resumed ones on their own model", () => {
    const model = "anthropic/claude-opus-5-5";
    expect(modelArg(buildPiLaunch({ ephemeral: false, defaultModel: model }).args)).toBe(model);
    expect(modelArg(buildPiLaunch({ ephemeral: true, defaultModel: model }).args)).toBe(model);
    expect(modelArg(buildPiLaunch({ ephemeral: false, continueLast: true, defaultModel: model }).args)).toBeUndefined();
    const session = join(mkdtempSync(join(tmpdir(), "pi-desk-session-")), "s.jsonl");
    writeFileSync(session, "");
    expect(modelArg(buildPiLaunch({ ephemeral: false, resumeSessionFile: session, defaultModel: model }).args)).toBeUndefined();
    expect(modelArg(buildPiLaunch({ ephemeral: false }).args)).toBeUndefined();
  });

  it("is set from the settings page, keeping the rest of settings.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-desk-model-"));
    const file = join(dir, "settings.json");
    writeFileSync(file, JSON.stringify({ secretsFile: "/x/secrets.env", kokoroPython: "/x/python" }));
    writeDefaultModel(dir, "anthropic/claude-opus-5-5");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ secretsFile: "/x/secrets.env", kokoroPython: "/x/python", defaultModel: "anthropic/claude-opus-5-5" });
    expect(defaultModelSetting(dir)).toEqual({ model: "anthropic/claude-opus-5-5", fromEnv: false });
    writeDefaultModel(dir, null);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ secretsFile: "/x/secrets.env", kokoroPython: "/x/python" });
    expect(defaultModelSetting(dir)).toEqual({ model: null, fromEnv: false });
    process.env["PI_DESK_DEFAULT_MODEL"] = "openai-codex/gpt-6-astra";
    expect(defaultModelSetting(dir)).toEqual({ model: "openai-codex/gpt-6-astra", fromEnv: true });
  });

  it("writes into a folder with no settings.json yet, and never over one it cannot read", () => {
    const fresh = join(mkdtempSync(join(tmpdir(), "pi-desk-model-")), "permissions");
    writeDefaultModel(fresh, "openrouter/anthropic/claude-x");
    expect(findDefaultModel(fresh)).toBe("openrouter/anthropic/claude-x");
    const broken = mkdtempSync(join(tmpdir(), "pi-desk-model-"));
    writeFileSync(join(broken, "settings.json"), "{ not json");
    expect(() => writeDefaultModel(broken, "anthropic/claude-opus-5-5")).toThrow(/not valid JSON/);
    expect(readFileSync(join(broken, "settings.json"), "utf8")).toBe("{ not json");
    expect(() => writeDefaultModel(broken, "--help/x")).toThrow(/provider\/id/);
  });

  it("accepts only provider/id, or null, from the page", () => {
    const parse = (model: unknown) => parseClientMsg(JSON.stringify({ kind: "set_default_model", reqId: "c1", model }));
    expect(parse("anthropic/claude-opus-5-5")).toEqual({ kind: "set_default_model", reqId: "c1", model: "anthropic/claude-opus-5-5" });
    expect(parse(null)).toEqual({ kind: "set_default_model", reqId: "c1", model: null });
    for (const bad of ["claude", "-x/y", "a/", "a/ b", "a//b", 5, "a/" + "b".repeat(300)]) expect(parse(bad)).toBeNull();
  });

  it("keeps the default in sight in the model menu, even when the short list does not have it", () => {
    const model = (provider: string, id: string): ModelChoice => ({ provider, id, name: id, contextWindow: 1, current: false });
    const models = [model("anthropic", "claude-opus-5-5"), model("anthropic", "claude-opus-5-1"), model("groq", "llama-9")];
    expect(defaultOutsidePinned(models, "anthropic/claude-opus-5-5")).toBeNull(); // already in the short list
    expect(defaultOutsidePinned(models, "anthropic/claude-opus-5-1")).toBe(models[1]); // an older one, found by search
    expect(defaultOutsidePinned(models, "groq/llama-9")).toBe(models[2]);
    expect(defaultOutsidePinned(models, "x/not-listed")).toBeNull();
    expect(defaultOutsidePinned(models, null)).toBeNull();
  });
});
