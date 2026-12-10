import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WEB_TOOLS, evaluate } from "../src/pi-extension/policy.ts";
import { secretReason } from "../src/pi-extension/secrets.ts";
import { WEB_SEARCH_KEYS_ENV, formatResults, readBraveKey, registerWebSearch, searchUrl, webSearch } from "../src/pi-extension/web-search.ts";
import type { Fetch } from "../src/pi-extension/web-search.ts";
import { buildPiLaunch, findSecretsFile } from "../src/server/pi-launch.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-desk-web-"));
const file = (name: string, text: string): string => {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
};

const BODY = {
  query: { original: "pi agent" },
  web: {
    results: [
      { title: "The <strong>Pi</strong> agent", url: "https://pi.example/one", description: "A coding agent &amp; harness.", age: "2 days ago", extra_snippets: ["More about it."] },
      { title: "No address" },
      { title: "Second", url: "https://pi.example/two", description: "x".repeat(900) },
    ],
  },
};

const fakeFetch = (status: number, body: unknown, seen: Array<{ url: string; headers: Record<string, string> }> = []): Fetch =>
  async (url, init) => {
    seen.push({ url, headers: init.headers });
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };

describe("the Brave key in a secrets file", () => {
  it("is found among other keys, with quotes, export and comments", () => {
    const path = file("a.env", "# keys\nOPENAI_API_KEY=sk-1\nexport BRAVE_SEARCH_API_KEY=\"bsk-123\"\n");
    expect(readBraveKey(path)).toBe("bsk-123");
  });
  it("accepts BRAVE_API_KEY too, and is null when absent, empty or the file is missing", () => {
    expect(readBraveKey(file("b.env", "BRAVE_API_KEY=k2\n"))).toBe("k2");
    expect(readBraveKey(file("c.env", "BRAVE_SEARCH_API_KEY=\nOTHER=1\n"))).toBeNull();
    expect(readBraveKey(join(dir, "missing.env"))).toBeNull();
  });
});

describe("the request", () => {
  it("carries the query and clamps the count", () => {
    const url = new URL(searchUrl({ query: "  pi agent  ", count: 99, freshness: "pw", country: "in" }));
    expect(url.host).toBe("api.search.brave.com");
    expect(url.searchParams.get("q")).toBe("pi agent");
    expect(url.searchParams.get("count")).toBe("20");
    expect(url.searchParams.get("freshness")).toBe("pw");
    expect(url.searchParams.get("country")).toBe("IN");
  });
  it("refuses an empty query and a bad country", () => {
    expect(() => searchUrl({ query: "  " })).toThrow(/empty/);
    expect(() => searchUrl({ query: "x", country: "India" })).toThrow(/two-letter/);
  });
});

describe("the results", () => {
  it("are numbered, plain text, with long snippets cut and results without an address left out", () => {
    const text = formatResults("pi agent", BODY);
    expect(text).toContain('Results for "pi agent":');
    expect(text).toContain("1. The Pi agent (2 days ago)\n   https://pi.example/one\n   A coding agent & harness.\n   More about it.");
    expect(text).toContain("3. Second\n   https://pi.example/two");
    expect(text).not.toContain("No address");
    expect(text).not.toContain("x".repeat(600));
  });
  it("say so when there are none", () => {
    expect(formatResults("zzz", { web: { results: [] } })).toBe('No web results for "zzz".');
  });
});

describe("a search", () => {
  it("sends the key as a header, never in the address", async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const text = await webSearch(file("d.env", "BRAVE_SEARCH_API_KEY=secret-key\n"), { query: "pi agent" }, fakeFetch(200, BODY, seen));
    expect(text).toContain("https://pi.example/one");
    expect(seen[0]?.headers["X-Subscription-Token"]).toBe("secret-key");
    expect(seen[0]?.url).not.toContain("secret-key");
  });
  it("without a key, says where to put it and calls nothing", async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const path = file("e.env", "OTHER=1\n");
    await expect(webSearch(path, { query: "x" }, fakeFetch(200, BODY, seen))).rejects.toThrow(`BRAVE_SEARCH_API_KEY=<key> to ${path}`);
    expect(seen).toHaveLength(0);
  });
  it("explains a refused key and a used-up limit, without the key", async () => {
    const path = file("f.env", "BRAVE_SEARCH_API_KEY=secret-key\n");
    await expect(webSearch(path, { query: "x" }, fakeFetch(401, {}))).rejects.toThrow(/refused the key/);
    await expect(webSearch(path, { query: "x" }, fakeFetch(429, {}))).rejects.toThrow(/limit/);
    await expect(webSearch(path, { query: "x" }, fakeFetch(401, {}))).rejects.not.toThrow(/secret-key/);
  });
});

describe("how Pi Desk offers it", () => {
  const saved = process.env["PI_DESK_SECRETS_FILE"];
  afterEach(() => {
    if (saved === undefined) delete process.env["PI_DESK_SECRETS_FILE"];
    else process.env["PI_DESK_SECRETS_FILE"] = saved;
  });

  it("runs without a question", () => {
    for (const tool of WEB_TOOLS) expect(evaluate(tool, { query: "x" }, { cwd: dir }, new Set()).action).toBe("allow");
  });
  it("is offered, with the file's path and not the key, only when a secrets file is configured", () => {
    const path = file("g.env", "BRAVE_SEARCH_API_KEY=secret-key\n");
    const on = buildPiLaunch({ ephemeral: true, webSearchKeys: path });
    expect(on.args[on.args.indexOf("--tools") + 1]).toContain("web_search");
    expect(on.env[WEB_SEARCH_KEYS_ENV]).toBe(path);
    expect(JSON.stringify(on)).not.toContain("secret-key");
    const off = buildPiLaunch({ ephemeral: true });
    expect(off.args[off.args.indexOf("--tools") + 1]).not.toContain("web_search");
  });
  it("finds the secrets file in settings.json, and ignores one that is not there", () => {
    delete process.env["PI_DESK_SECRETS_FILE"];
    const settings = mkdtempSync(join(tmpdir(), "pi-desk-settings-"));
    const path = file("h.env", "BRAVE_SEARCH_API_KEY=k\n");
    writeFileSync(join(settings, "settings.json"), JSON.stringify({ secretsFile: path }));
    expect(findSecretsFile(settings)).toBe(path);
    writeFileSync(join(settings, "settings.json"), JSON.stringify({ secretsFile: join(dir, "nope.env") }));
    expect(findSecretsFile(settings)).toBeUndefined();
  });
  it("registers the tool with Pi", () => {
    const names: string[] = [];
    registerWebSearch({ registerTool: ((tool: { name: string }) => names.push(tool.name)) as never }, join(dir, "x.env"), fakeFetch(200, BODY));
    expect(names).toEqual(["web_search"]);
  });
  it("keeps a .secrets.env file closed to reading anywhere", () => {
    expect(secretReason("/somewhere/.secrets.env", "/home/me")).not.toBeNull();
    expect(secretReason("/somewhere/.secrets.env.example", "/home/me")).toBeNull();
  });
});
