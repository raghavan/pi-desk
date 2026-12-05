/**
 * HTTP + WebSocket front door. Serves the browser bundle and relays between
 * browser sockets and the AgentHost.
 *
 * Security model (single user, this machine only):
 *  1. Bind to 127.0.0.1 — never reachable from the network.
 *  2. Check the `Host` header — defeats DNS rebinding, where a hostile site
 *     makes its own domain name resolve to 127.0.0.1.
 *  3. Check `Origin` on the WebSocket upgrade — defeats a hostile page in your
 *     browser opening a socket to us (browsers always send the true Origin).
 *  4. A random per-launch token, exchanged once for an HttpOnly cookie —
 *     keeps out other local users and processes that cannot see your terminal.
 *
 * Two routes carry image bytes, so that they never ride in the state or on the
 * socket (see `shared/images.ts`):
 *   POST /upload      the body is one image; the reply is its reference
 *   GET  /blob/<ref>  the bytes of an image in the blob store
 * The upload is the only request that changes anything, so it also has to
 * carry our own `Origin`: a page on another site cannot make the browser send
 * that, whatever cookie the browser holds.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { extname, join, normalize, sep } from "node:path";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";
import { MAX_IMAGE_BYTES, isBlobId } from "../shared/images.ts";
import { parseClientMsg } from "../shared/protocol.ts";
import type { ClientMsg, ServerMsg } from "../shared/protocol.ts";
import type { Query } from "../shared/queries.ts";
import type { AgentHost } from "./agent-host.ts";
import type { BlobStore } from "./blob-store.ts";

export const BIND_HOST = "127.0.0.1";

export interface WebServerOptions {
  port: number;
  agent: AgentHost;
  /** Directory with the built browser bundle (production mode). */
  clientDir: string;
  /** Use Vite's dev middleware (hot reload) instead of the built bundle. */
  dev: boolean;
  /** Fixed token for tests; random per launch otherwise. */
  token?: string;
  /** Answers the reader pane's questions. Without it, the reader reports that it is unavailable. */
  reader?: QueryAnswerer;
  /**
   * Shows the app's own folder dialog (the Mac app). When this is set, the page
   * may only ask for the dialog; it may not name a folder to add itself. When
   * it is not set (the browser form), the page sends the path.
   */
  chooseFolder?: () => void;
}

/** The one thing the web server needs from the reader service. */
export interface QueryAnswerer {
  answer(query: Query): Promise<unknown>;
}

export interface RunningWebServer {
  /** The link to open, including the one-time token. */
  url: string;
  port: number;
  token: string;
  close(): Promise<void>;
}

type Middleware = (req: IncomingMessage, res: ServerResponse, next: () => void) => void;

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

export async function startWebServer(options: WebServerOptions): Promise<RunningWebServer> {
  const token = options.token ?? randomBytes(24).toString("base64url");
  const server = createServer();

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, BIND_HOST, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : options.port;

  const cookieName = `pidesk_${port}`;
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const allowedOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);

  const hostAllowed = (req: IncomingMessage) => allowedHosts.has(req.headers.host ?? "");
  const hasSession = (req: IncomingMessage) => safeEqual(readCookie(req, cookieName), token);

  const vite = options.dev ? await createViteMiddleware(server) : null;

  server.on("request", (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Cache-Control", "no-store");

    if (!hostAllowed(req)) return void sendText(res, 403, "Forbidden: unexpected Host header.");
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);

    if (req.method === "POST" && url.pathname === "/upload") {
      if (!hasSession(req)) return void sendText(res, 401, "Not signed in to this Pi Desk server.");
      if (!allowedOrigins.has(req.headers.origin ?? "")) return void sendText(res, 403, "Forbidden: unexpected Origin header.");
      return void receiveUpload(req, res, options.agent.blobs);
    }
    if (req.method !== "GET" && req.method !== "HEAD") return void sendText(res, 405, "Method not allowed.");

    // One-time token exchange: /?t=<token> sets the cookie and redirects to a
    // clean URL, so the token does not linger in the address bar or history.
    const offered = url.searchParams.get("t");
    if (offered !== null) {
      if (!safeEqual(offered, token)) return void sendText(res, 403, "Forbidden: wrong or expired link.");
      res.setHeader("Set-Cookie", `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/`);
      res.writeHead(302, { Location: "/" });
      return void res.end();
    }
    if (!hasSession(req)) {
      return void sendText(res, 401, "Pi Desk: open the link printed in the terminal where the server is running.");
    }

    if (url.pathname.startsWith("/blob/")) return void serveBlob(options.agent.blobs, url.pathname.slice("/blob/".length), req, res);
    if (vite) return void vite(req, res, () => sendText(res, 404, "Not found."));
    serveStatic(options.clientDir, url.pathname, res);
  });

  // ---- WebSocket ------------------------------------------------------------

  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path !== "/ws") return; // not ours (in dev, Vite's hot-reload socket shares this server)
    const origin = req.headers.origin ?? "";
    if (!hostAllowed(req) || !allowedOrigins.has(origin) || !hasSession(req)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => attachClient(ws, options.agent, options.reader, options.chooseFolder));
  });

  return {
    url: `http://${BIND_HOST}:${port}/?t=${token}`,
    port,
    token,
    async close() {
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Wire one browser socket to the agent host. */
function attachClient(ws: WebSocket, agent: AgentHost, reader: QueryAnswerer | undefined, chooseFolder: (() => void) | undefined): void {
  const send = (msg: ServerMsg) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  };

  const { snapshot, unsubscribe } = agent.subscribe(send);
  send(snapshot);

  ws.on("close", unsubscribe);
  ws.on("error", unsubscribe);
  ws.on("message", (data, isBinary) => {
    const msg = isBinary ? null : parseClientMsg(data.toString());
    if (msg === null) return; // ignore anything that is not a valid intent
    if (msg.kind === "query") void answerQuery(msg.reqId, msg.query, agent, reader, send);
    else void handleClientMsg(msg, agent, send, chooseFolder);
  });
}

/** A question from the reader: exactly one `answer` goes back, whatever happens. */
async function answerQuery(reqId: string, query: Query, agent: AgentHost, reader: QueryAnswerer | undefined, send: (msg: ServerMsg) => void): Promise<void> {
  try {
    // Questions about the session go to the agent host; questions about files and code to the reader.
    let data: unknown;
    if (query.type === "sessions") data = await agent.listSessions();
    else if (query.type === "models") data = await agent.listModels();
    else if (reader) data = await reader.answer(query);
    else throw new Error("The reader is not available in this server.");
    send({ kind: "answer", reqId, ok: true, data });
  } catch (err) {
    send({ kind: "answer", reqId, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}

async function handleClientMsg(msg: Exclude<ClientMsg, { kind: "query" }>, agent: AgentHost, send: (msg: ServerMsg) => void, chooseFolder: (() => void) | undefined): Promise<void> {
  if (msg.kind === "resync") return send(agent.snapshot());
  try {
    switch (msg.kind) {
      case "prompt":
        await agent.prompt(msg.text, msg.images ?? []);
        break;
      case "abort":
        await agent.abort();
        break;
      case "restart_agent":
        await agent.restart();
        break;
      case "permission":
        agent.answerPermission(msg.requestId, msg.choice);
        break;
      case "new_session":
        await agent.newSession();
        break;
      case "switch_session":
        await agent.switchSession(msg.path);
        break;
      case "set_model":
        await agent.setModel(msg.provider, msg.modelId);
        break;
      case "set_thinking":
        await agent.setThinkingLevel(msg.level);
        break;
      case "choose_folder":
        if (!chooseFolder) throw new Error("There is no folder dialog here. Type the folder's path instead.");
        chooseFolder();
        break;
      case "add_folder":
        // In the app the path comes from the app's dialog, never from the page.
        if (chooseFolder) throw new Error("Use the Add folder button: the app asks which folder.");
        agent.addFolder(msg.path);
        break;
      case "remove_folder":
        agent.removeFolder(msg.path);
        break;
    }
    send({ kind: "result", reqId: msg.reqId, ok: true });
  } catch (err) {
    send({ kind: "result", reqId: msg.reqId, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}

// ---- helpers ----------------------------------------------------------------

function serveStatic(clientDir: string, pathname: string, res: ServerResponse): void {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return sendText(res, 400, "Bad request.");
  }
  const relative = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
  const file = normalize(join(clientDir, relative));
  // Never serve anything outside the bundle directory (blocks "../" tricks).
  if (file !== clientDir && !file.startsWith(clientDir + sep)) return sendText(res, 403, "Forbidden.");

  if (!existsSync(file) || !statSync(file).isFile()) {
    if (!existsSync(join(clientDir, "index.html"))) {
      return sendText(res, 503, 'The browser bundle is not built yet. Run "npm run build" (or "npm run dev").');
    }
    return sendText(res, 404, "Not found.");
  }
  res.setHeader("Content-Type", MIME[extname(file)] ?? "application/octet-stream");
  if (extname(file) === ".html") {
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
    );
  }
  res.writeHead(200);
  createReadStream(file).pipe(res);
}

/** Read one image from the request body into the blob store and answer with its reference. */
function receiveUpload(req: IncomingMessage, res: ServerResponse, blobs: BlobStore): void {
  const tooLarge = `The image is larger than ${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))} MB.`;
  if (Number(req.headers["content-length"] ?? 0) > MAX_IMAGE_BYTES) {
    // Answer without reading the body; closing the connection stops the sender.
    res.setHeader("Connection", "close");
    return sendText(res, 413, tooLarge);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  let refused = false;
  req.on("data", (chunk: Buffer) => {
    if (refused) return;
    size += chunk.length;
    if (size > MAX_IMAGE_BYTES) {
      refused = true;
      res.setHeader("Connection", "close");
      sendText(res, 413, tooLarge);
      return;
    }
    chunks.push(chunk);
  });
  req.on("error", () => {
    if (!res.headersSent) sendText(res, 400, "The upload was cut off.");
  });
  req.on("end", () => {
    if (refused) return;
    if (size === 0) return sendText(res, 400, "The upload was empty.");
    const ref = blobs.put(Buffer.concat(chunks));
    if (ref === null) return sendText(res, 415, "Not a PNG, JPEG, GIF or WebP image.");
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(ref));
  });
}

function serveBlob(blobs: BlobStore, id: string, req: IncomingMessage, res: ServerResponse): void {
  const image = isBlobId(id) ? blobs.get(id) : undefined;
  if (!image) return sendText(res, 404, "No such image. It may have been dropped to free memory.");
  res.writeHead(200, {
    // Only ever one of four image types, decided from the bytes when they were stored.
    "Content-Type": image.mimeType,
    "Content-Length": image.bytes.length,
    // The URL is the hash of the content, so the content behind it cannot change.
    "Cache-Control": "private, max-age=31536000, immutable",
    // If someone opens the URL directly, nothing in the response may run or load anything.
    "Content-Security-Policy": "default-src 'none'; sandbox",
  });
  res.end(req.method === "HEAD" ? undefined : image.bytes);
}

function sendText(res: ServerResponse, status: number, text: string): void {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(`${text}\n`);
}

function readCookie(req: IncomingMessage, name: string): string {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq !== -1 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return "";
}

/** Constant-time comparison, so response timing does not leak the token. */
function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

async function createViteMiddleware(server: Server): Promise<Middleware> {
  // Imported lazily: Vite is a dev dependency and is not needed in production mode.
  const { createServer: createViteServer } = await import("vite");
  const vite = await createViteServer({
    appType: "spa",
    server: { middlewareMode: true, hmr: { server } },
  });
  return vite.middlewares as unknown as Middleware;
}
