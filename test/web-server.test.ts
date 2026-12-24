import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { AgentHost } from "../src/server/agent-host.ts";
import { startWebServer } from "../src/server/web-server.ts";
import type { RunningWebServer } from "../src/server/web-server.ts";
import type { ServerMsg } from "../src/shared/protocol.ts";
import type { Query } from "../src/shared/queries.ts";
import { fakeSpawner, until } from "./helpers/fake-child.ts";

const TOKEN = "test-token-123";
let running: RunningWebServer | null = null;
afterEach(async () => {
  await running?.close();
  running = null;
});

async function boot(reader?: { answer(query: Query): Promise<unknown> }, prefsFile?: string, settingsDir?: string) {
  const clientDir = mkdtempSync(join(tmpdir(), "pi-desk-client-"));
  writeFileSync(join(clientDir, "index.html"), "<!doctype html><title>Pi Desk</title>");
  const spawner = fakeSpawner((child) => {
    child.onCommand = (c) => {
      if (c.type === "get_state") {
        child.announceGate();
        child.ok(c, { sessionId: "s1", thinkingLevel: "off", isStreaming: false });
      }
      else if (c.type === "get_messages") child.ok(c, { messages: [] });
      else if (c.type === "prompt") child.ok(c, { disposition: "started" });
      else child.ok(c);
    };
  });
  const agent = new AgentHost({ projectDir: "/project", spawn: spawner.spawn, launch: () => ({ command: "pi", args: [], env: {} }), shutdownGraceMs: 20 });
  await agent.start();
  running = await startWebServer({ port: 0, agent, clientDir, dev: false, token: TOKEN, ...(reader ? { reader } : {}), ...(prefsFile ? { prefsFile } : {}), ...(settingsDir ? { settingsDir } : {}) });
  const origin = `http://127.0.0.1:${running.port}`;
  return { agent, spawner, origin, port: running.port, cookie: `pidesk_${running.port}=${running.session}` };
}

/** Plain HTTP GET that lets us set any header, including a hostile Host. */
function get(port: number, path: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: "GET", headers }, (res) => {
      let body = "";
      res.on("data", (c: Buffer) => (body += c.toString()));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

/** Try to open the WebSocket; resolves with the socket or the HTTP status that refused it. */
function openSocket(port: number, headers: Record<string, string>) {
  return new Promise<{ ws?: WebSocket; status?: number; first?: ServerMsg }>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
    ws.on("unexpected-response", (_req, res) => resolve({ status: res.statusCode ?? 0 }));
    ws.on("error", () => {});
    ws.once("message", (data) => resolve({ ws, first: JSON.parse(data.toString()) as ServerMsg }));
  });
}

describe("web server: who may talk to it", () => {
  it("listens on 127.0.0.1 only", async () => {
    await boot();
    expect(running!.url.startsWith("http://127.0.0.1:")).toBe(true);
  });

  it("refuses a request whose Host header is not ours (DNS rebinding)", async () => {
    const { port, cookie } = await boot();
    const res = await get(port, "/", { Host: "evil.example.com", Cookie: cookie });
    expect(res.status).toBe(403);
  });

  it("refuses pages without the session cookie", async () => {
    const { port } = await boot();
    expect((await get(port, "/")).status).toBe(401);
  });

  it("refuses a wrong token", async () => {
    const { port } = await boot();
    expect((await get(port, "/?t=wrong")).status).toBe(403);
  });

  it("exchanges the token for an HttpOnly, SameSite=Strict cookie and redirects to a clean URL", async () => {
    const { port } = await boot();
    const res = await get(port, `/?t=${TOKEN}`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("/");
    const setCookie = String(res.headers["set-cookie"]);
    // The cookie is a value of its own, not the token the address carried.
    expect(setCookie).toContain(`pidesk_${port}=${running?.session}`);
    expect(setCookie).not.toContain(TOKEN);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
  });

  it("takes the link once: afterwards it signs nobody else in, and a browser already signed in is sent on", async () => {
    const { port, cookie } = await boot();
    expect((await get(port, `/?t=${TOKEN}`)).status).toBe(302);
    // A second browser: told what happened and what to do, not just "forbidden".
    const second = await get(port, `/?t=${TOKEN}`);
    expect(second.status).toBe(403);
    expect(second.body).toMatch(/already used, in another browser or window.*Go back to that window, or quit Pi Desk and start it again/);
    expect((await get(port, "/?t=wrong")).body).toContain("Forbidden: wrong or expired link."); // a guess learns nothing
    // The same browser going straight to the page, with no link: told where the link is and that it works once.
    const bare = await get(port, "/");
    expect(bare.status).toBe(401);
    expect(bare.body).toMatch(/not signed in.*link printed in the terminal.*works once/);
    // The token itself is no cookie.
    expect((await get(port, "/", { Cookie: `pidesk_${port}=${TOKEN}` })).status).toBe(401);
    // Signed in already (the app loading its link again, a second click on it): no new cookie, on to the page.
    const again = await get(port, `/?t=${TOKEN}`, { Cookie: cookie });
    expect(again.status).toBe(302);
    expect(again.headers["set-cookie"]).toBeUndefined();
  });

  it("serves the app with the cookie, with a restrictive Content-Security-Policy", async () => {
    const { port, cookie } = await boot();
    const res = await get(port, "/", { Cookie: cookie });
    expect(res.status).toBe(200);
    expect(res.body).toContain("Pi Desk");
    expect(String(res.headers["content-security-policy"])).toContain("default-src 'self'");
  });

  it("does not serve files outside the bundle folder", async () => {
    const { port, cookie } = await boot();
    const res = await get(port, "/..%2f..%2f..%2fetc%2fpasswd", { Cookie: cookie });
    expect([403, 404]).toContain(res.status);
    expect(res.body).not.toContain("root:");
  });

  it("refuses non-GET methods", async () => {
    const { port, cookie } = await boot();
    const res = await new Promise<number>((resolve) => {
      const req = request({ host: "127.0.0.1", port, path: "/", method: "POST", headers: { Cookie: cookie } }, (r) => resolve(r.statusCode ?? 0));
      req.end();
    });
    expect(res).toBe(405);
  });
});

/** POST a JSON body with the given headers. */
function post(port: number, path: string, body: string, headers: Record<string, string>) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: "POST", headers: { "Content-Type": "application/json", ...headers } }, (res) => {
      let text = "";
      res.on("data", (c: Buffer) => (text += c.toString()));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

describe("web server: the page's view settings", () => {
  it("keeps them in a file, so they outlive the app and its changing port", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "pi-desk-prefs-")), "ui-prefs.json");
    const { port, origin, cookie } = await boot(undefined, file);
    expect(JSON.parse((await get(port, "/prefs", { Cookie: cookie })).body)).toEqual({});
    const saved = await post(port, "/prefs", JSON.stringify({ key: "pi-desk.sidebar-width", value: "320" }), { Cookie: cookie, Origin: origin });
    expect(saved.status).toBe(200);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ "pi-desk.sidebar-width": "320" });
    expect(JSON.parse((await get(port, "/prefs", { Cookie: cookie })).body)).toEqual({ "pi-desk.sidebar-width": "320" });
    await post(port, "/prefs", JSON.stringify({ key: "pi-desk.sidebar-width", value: null }), { Cookie: cookie, Origin: origin });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({});
  });

  it("refuses a change without the cookie, from another origin, or outside the rules", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "pi-desk-prefs-")), "ui-prefs.json");
    const { port, origin, cookie } = await boot(undefined, file);
    const body = JSON.stringify({ key: "pi-desk.sidebar-width", value: "320" });
    expect((await post(port, "/prefs", body, { Origin: origin })).status).toBe(401);
    expect((await post(port, "/prefs", body, { Cookie: cookie, Origin: "http://evil.example.com" })).status).toBe(403);
    expect((await post(port, "/prefs", JSON.stringify({ key: "other", value: "x" }), { Cookie: cookie, Origin: origin })).status).toBe(400);
    expect((await post(port, "/prefs", JSON.stringify({ key: "pi-desk.x", value: "y".repeat(500) }), { Cookie: cookie, Origin: origin })).status).toBe(400);
    expect((await post(port, "/prefs", "x".repeat(5000), { Cookie: cookie, Origin: origin })).status).toBe(413);
    expect((await get(port, "/prefs", {})).status).toBe(401);
    expect(existsSync(file)).toBe(false);
  });
});

describe("web server: WebSocket", () => {
  it("refuses a socket from another origin, even with a valid cookie (cross-site hijacking)", async () => {
    const { port, cookie } = await boot();
    expect((await openSocket(port, { Origin: "http://evil.example.com", Cookie: cookie })).status).toBe(403);
  });

  it("refuses a socket without the cookie", async () => {
    const { port, origin } = await boot();
    expect((await openSocket(port, { Origin: origin })).status).toBe(403);
  });

  it("sends a snapshot first, then relays intents and returns one result per request", async () => {
    const { port, origin, cookie, spawner } = await boot();
    const { ws, first } = await openSocket(port, { Origin: origin, Cookie: cookie });
    expect(first).toMatchObject({ kind: "snapshot", state: { agent: { phase: "ready" } } });

    const results: ServerMsg[] = [];
    ws!.on("message", (data) => results.push(JSON.parse(data.toString()) as ServerMsg));
    ws!.send(JSON.stringify({ kind: "prompt", reqId: "c1", text: "hello" }));
    await until(() => results.some((m) => m.kind === "result"));
    expect(results.find((m) => m.kind === "result")).toEqual({ kind: "result", reqId: "c1", ok: true });
    expect(spawner.children[0]!.received.at(-1)).toMatchObject({ type: "prompt", message: "hello" });
    ws!.close();
  });

  it("answers each reader question exactly once: with the data, or with the reason it could not", async () => {
    const asked: Query[] = [];
    const reader = {
      async answer(query: Query) {
        asked.push(query);
        const path = "path" in query ? query.path : "";
        if (path === "secret") throw new Error("secret is outside the project folder, so the reader will not open it.");
        return { path: `/project/${path}`, text: "hi" };
      },
    };
    const { port, origin, cookie, spawner } = await boot(reader);
    const { ws } = await openSocket(port, { Origin: origin, Cookie: cookie });
    const answers: ServerMsg[] = [];
    ws!.on("message", (data) => {
      const msg = JSON.parse(data.toString()) as ServerMsg;
      if (msg.kind === "answer") answers.push(msg);
    });
    const piSaw = spawner.children[0]!.received.length;
    ws!.send(JSON.stringify({ kind: "query", reqId: "q1", query: { type: "file", path: "a.ts", junk: true } }));
    ws!.send(JSON.stringify({ kind: "query", reqId: "q2", query: { type: "file", path: "secret" } }));
    ws!.send(JSON.stringify({ kind: "query", reqId: "q3", query: { type: "shell", path: "a.ts" } })); // not a question: ignored
    await until(() => answers.length === 2);
    expect(answers).toEqual([
      { kind: "answer", reqId: "q1", ok: true, data: { path: "/project/a.ts", text: "hi" } },
      { kind: "answer", reqId: "q2", ok: false, error: "secret is outside the project folder, so the reader will not open it." },
    ]);
    expect(asked).toEqual([{ type: "file", path: "a.ts" }, { type: "file", path: "secret" }]); // validated, extra fields gone
    expect(spawner.children[0]!.received.length).toBe(piSaw); // a reader question never reaches the agent
    ws!.close();
  });

  it("says so when the server has no reader", async () => {
    const { port, origin, cookie } = await boot();
    const { ws } = await openSocket(port, { Origin: origin, Cookie: cookie });
    const answers: ServerMsg[] = [];
    ws!.on("message", (data) => answers.push(JSON.parse(data.toString()) as ServerMsg));
    ws!.send(JSON.stringify({ kind: "query", reqId: "q1", query: { type: "file", path: "a.ts" } }));
    await until(() => answers.length === 1);
    expect(answers[0]).toMatchObject({ kind: "answer", reqId: "q1", ok: false, error: expect.stringContaining("not available") });
    ws!.close();
  });

  it("ignores invalid messages and answers a resync with a snapshot", async () => {
    const { port, origin, cookie, spawner } = await boot();
    const { ws } = await openSocket(port, { Origin: origin, Cookie: cookie });
    const received: ServerMsg[] = [];
    ws!.on("message", (data) => received.push(JSON.parse(data.toString()) as ServerMsg));
    const before = spawner.children[0]!.received.length;
    ws!.send("not json");
    ws!.send(JSON.stringify({ kind: "bash", reqId: "c1", command: "rm -rf /" }));
    ws!.send(JSON.stringify({ kind: "resync" }));
    await until(() => received.some((m) => m.kind === "snapshot"));
    expect(spawner.children[0]!.received).toHaveLength(before); // nothing reached Pi
    ws!.close();
  });

  it("returns the reason when the agent refuses a request", async () => {
    const { port, origin, cookie, agent } = await boot();
    await agent.stop();
    const { ws } = await openSocket(port, { Origin: origin, Cookie: cookie });
    const received: ServerMsg[] = [];
    ws!.on("message", (data) => received.push(JSON.parse(data.toString()) as ServerMsg));
    ws!.send(JSON.stringify({ kind: "prompt", reqId: "c9", text: "hello" }));
    await until(() => received.some((m) => m.kind === "result"));
    expect(received.find((m) => m.kind === "result")).toEqual({ kind: "result", reqId: "c9", ok: false, error: "The agent is not running." });
    ws!.close();
  });
});

describe("web server: the default model", () => {
  it("is read and set from the page, in settings.json, without reaching Pi", async () => {
    const settingsDir = mkdtempSync(join(tmpdir(), "pi-desk-settings-"));
    writeFileSync(join(settingsDir, "settings.json"), JSON.stringify({ secretsFile: "/x/secrets.env" }));
    const { port, origin, cookie, spawner } = await boot(undefined, undefined, settingsDir);
    const { ws } = await openSocket(port, { Origin: origin, Cookie: cookie });
    const received: ServerMsg[] = [];
    ws!.on("message", (data) => received.push(JSON.parse(data.toString()) as ServerMsg));
    const piSaw = spawner.children[0]!.received.length;
    ws!.send(JSON.stringify({ kind: "set_default_model", reqId: "c1", model: "anthropic/claude-opus-5-5" }));
    await until(() => received.some((m) => m.kind === "result"));
    expect(received.find((m) => m.kind === "result")).toEqual({ kind: "result", reqId: "c1", ok: true });
    ws!.send(JSON.stringify({ kind: "query", reqId: "q1", query: { type: "default_model" } }));
    await until(() => received.some((m) => m.kind === "answer"));
    expect(received.find((m) => m.kind === "answer")).toEqual({ kind: "answer", reqId: "q1", ok: true, data: { model: "anthropic/claude-opus-5-5", fromEnv: false } });
    expect(JSON.parse(readFileSync(join(settingsDir, "settings.json"), "utf8"))).toEqual({ secretsFile: "/x/secrets.env", defaultModel: "anthropic/claude-opus-5-5" });
    expect(spawner.children[0]!.received.length).toBe(piSaw); // the running thread keeps its model
    ws!.close();
  });

  it("cannot be changed from the page while PI_DESK_DEFAULT_MODEL sets it", async () => {
    const settingsDir = mkdtempSync(join(tmpdir(), "pi-desk-settings-"));
    process.env["PI_DESK_DEFAULT_MODEL"] = "openai/gpt-x";
    try {
      const { port, origin, cookie } = await boot(undefined, undefined, settingsDir);
      const { ws } = await openSocket(port, { Origin: origin, Cookie: cookie });
      const received: ServerMsg[] = [];
      ws!.on("message", (data) => received.push(JSON.parse(data.toString()) as ServerMsg));
      ws!.send(JSON.stringify({ kind: "set_default_model", reqId: "c1", model: null }));
      await until(() => received.some((m) => m.kind === "result"));
      expect(received.find((m) => m.kind === "result")).toMatchObject({ kind: "result", reqId: "c1", ok: false, error: expect.stringContaining("PI_DESK_DEFAULT_MODEL") });
      expect(existsSync(join(settingsDir, "settings.json"))).toBe(false);
      ws!.close();
    } finally {
      delete process.env["PI_DESK_DEFAULT_MODEL"];
    }
  });
});
