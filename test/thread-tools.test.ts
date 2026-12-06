import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { registerThreadTools } from "../src/pi-extension/thread-tools.ts";
import { evaluate } from "../src/pi-extension/policy.ts";
import { buildPiLaunch } from "../src/server/pi-launch.ts";
import { decodeAsk } from "../src/shared/permission-wire.ts";
import { decodeThreadToolRequest, parseThreadToolRequest, THREAD_REQUEST_PREFIX, THREAD_TOOLS_ENV } from "../src/shared/thread-tool-wire.ts";

type Tool = { name: string; execute: (id: string, params: never, signal: AbortSignal | undefined, update: undefined, ctx: ExtensionToolContext) => Promise<unknown> };
function tools() {
  const found: Tool[] = [];
  registerThreadTools({ registerTool: (tool: never) => void found.push(tool) } as never);
  return found;
}
function context(answer: string | undefined = "once") {
  const input = vi.fn(async (_title: string) => JSON.stringify({ ok: true, data: { threadId: "new" } }));
  const select = vi.fn(async (_title: string): Promise<string | undefined> => answer);
  return { ctx: { mode: "rpc", hasUI: true, ui: { input, select } } as unknown as ExtensionToolContext, input, select };
}

describe("thread tool protocol", () => {
  it("rejects extra fields, unsupported actions, blank inputs and oversized handoffs", () => {
    const good = { action: "start", project: "p", title: "T", open: false };
    expect(parseThreadToolRequest(good)).toEqual(good);
    for (const bad of [null, {}, { action: "delete" }, { action: "list", folder: "/outside" }, { ...good, title: " " }, { ...good, message: "x".repeat(16001) }, { ...good, permissions: "all" }, { ...good, open: "true" }]) expect(parseThreadToolRequest(bad)).toBeNull();
    expect(decodeThreadToolRequest(THREAD_REQUEST_PREFIX + "{")).toBeNull();
  });
  it("offers tools only in launches with a hub", () => {
    const normal = buildPiLaunch({ ephemeral: true });
    const hub = buildPiLaunch({ ephemeral: false, threadTools: true });
    expect(normal.args.join(" ")).not.toContain("start_thread");
    expect(normal.env[THREAD_TOOLS_ENV]).toBe("0");
    expect(hub.args.join(" ")).toContain("list_projects,start_thread");
    expect(hub.env[THREAD_TOOLS_ENV]).toBe("1");
    expect(evaluate("start_thread", {}, { cwd: "/p" }, new Set()).action).toBe("allow");
    expect(evaluate("delete_thread", {}, { cwd: "/p" }, new Set()).action).toBe("block");
  });
});

describe("thread tools", () => {
  it("lists projects without asking, using only the RPC bridge", async () => {
    const { ctx, input, select } = context();
    await tools()[0]!.execute("call", {} as never, undefined, undefined, ctx);
    expect(select).not.toHaveBeenCalled();
    expect(decodeThreadToolRequest(input.mock.calls[0]?.[0] as unknown as string)).toEqual({ action: "list" });
  });
  it("asks once with the complete handoff before performing a mutation", async () => {
    const { ctx, input, select } = context();
    await tools()[1]!.execute("call", { project: "p", title: "Report", message: "Build it" } as never, undefined, undefined, ctx);
    const ask = decodeAsk(select.mock.calls[0]?.[0]);
    expect(ask).toMatchObject({ toolName: "start_thread", choices: ["once", "deny"], command: expect.stringContaining("Build it") });
    expect(decodeThreadToolRequest(input.mock.calls[0]?.[0] as unknown as string)).toEqual({ action: "start", project: "p", title: "Report", message: "Build it", open: true });
  });
  it("does not create after denial, dismissal, abort, or outside RPC", async () => {
    for (const answer of ["deny", "unexpected", undefined]) {
      const c = context(answer);
      // Explicitly make undefined a dismissal rather than the helper's default.
      if (answer === undefined) c.select.mockResolvedValue(undefined);
      await expect(tools()[1]!.execute("call", { project: "p", title: "T" } as never, undefined, undefined, c.ctx)).rejects.toThrow(/not approved/);
      expect(c.input).not.toHaveBeenCalled();
    }
    const c = context();
    await expect(tools()[0]!.execute("call", {} as never, AbortSignal.abort(), undefined, c.ctx)).rejects.toThrow();
    await expect(tools()[0]!.execute("call", {} as never, undefined, undefined, { ...c.ctx, mode: "tui" })).rejects.toThrow(/require/);
    expect(c.input).not.toHaveBeenCalled();
  });
  it("reports host failure and ambiguous completion instead of claiming success", async () => {
    const c = context();
    c.input.mockResolvedValue(JSON.stringify({ ok: false, error: "Unknown project" }));
    await expect(tools()[0]!.execute("call", {} as never, undefined, undefined, c.ctx)).rejects.toThrow("Unknown project");
    c.input.mockResolvedValue(undefined as never);
    await expect(tools()[0]!.execute("call", {} as never, undefined, undefined, c.ctx)).rejects.toThrow(/may have completed/);
  });
});
