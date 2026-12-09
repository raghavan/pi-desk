import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildPiLaunch, findDefaultModel } from "../src/server/pi-launch.ts";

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
});
