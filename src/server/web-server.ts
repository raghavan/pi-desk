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
 *  4. A random per-launch token in the link, exchanged once for an HttpOnly
 *     cookie that holds a different random value — keeps out other local
 *     users and processes that cannot see your terminal. The link works one
 *     time: what the terminal, the address bar or the browser's history saw
 *     opens nothing afterwards.
 *
 * Two routes carry image bytes, so that they never ride in the state or on the
 * socket (see `shared/images.ts`):
 *   POST /upload      the body is one image; the reply is its reference
 *   GET  /blob/<ref>  the bytes of an image in the blob store
 * and two carry a page the reader previews (see `page-store.ts`):
 *   POST /page        the body is the text of an `.html` file; the reply is its address
 *   GET  /page/<id>   that page, locked down like an `.html` artifact
 * The two POSTs are the only requests that change anything, so they also have
 * to carry our own `Origin`: a page on another site cannot make the browser
 * send that, whatever cookie the browser holds.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { extname, join, normalize, sep } from "node:path";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";
import { SERVER_PORT_ENV } from "../pi-extension/sandbox.ts";
import { MAX_IMAGE_BYTES, isBlobId } from "../shared/images.ts";
import { parseClientMsg } from "../shared/protocol.ts";
import type { ClientMsg, ServerMsg } from "../shared/protocol.ts";
import type { Query } from "../shared/queries.ts";
import type { AgentHost } from "./agent-host.ts";
import type { BlobStore } from "./blob-store.ts";
import { KB_MIME, KB_PAGE, kbFile } from "./knowledge.ts";
import { MAX_PAGE_BYTES, PageStore, isPageId } from "./page-store.ts";
import type { ThreadHub } from "./thread-hub.ts";
import { defaultModelSetting, writeDefaultModel } from "./pi-launch.ts";
import { applyUiPref, readUiPrefs, writeUiPrefs } from "./ui-prefs.ts";

export const BIND_HOST = "127.0.0.1";

export interface WebServerOptions {
  port: number;
  /** The one conversation this server has, when it has no hub (the recording, `--ephemeral`, tests). */
  agent?: AgentHost;
  /** Workspaces and threads. With a hub, each page shows one of its threads and `agent` and `reader` are not used. */
  hub?: ThreadHub;
  /** Where image bytes are kept. With a hub every thread shares one store. Default: the agent's. */
  blobs?: BlobStore;
  /** The knowledge base folder, for the `/kb/` route. Without it that route answers 404. */
  kbRoot?: string;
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
  chooseFolder?: (purpose?: string) => void;
  /** The file for the page's small view settings (`/prefs`, see `ui-prefs.ts`). Without it they are not kept. */
  prefsFile?: string;
  /** Pi Desk's settings folder (beside `settings.json`), sealed against Pi. Without it the default model cannot be read or set here. */
  settingsDir?: string;
}

/** The one thing the web server needs from the reader service. */
export interface QueryAnswerer {
  answer(query: Query): Promise<unknown>;
  readImage?(path: string): Buffer;
}

export interface RunningWebServer {
  /** The link to open, including the one-time token. */
  url: string;
  port: number;
  /** The token in the link. Spent by the first request that offers it. */
  token: string;
  /** The value of the session cookie (`pidesk_<port>`) the link is exchanged for. Never part of any address. */
  session: string;
  close(): Promise<void>;
}

/** What a second browser sees when it follows the link: the link signs in one browser, once. */
const LINK_USED =
  "Pi Desk: this link was already used, in another browser or window. It works once. Go back to that window, or quit Pi Desk and start it again for a new link.";

const NOT_SIGNED_IN =
  "Pi Desk: this browser is not signed in. Open the link printed in the terminal where the server is running. The link works once: if it was already used, go back to the window it opened, or quit Pi Desk and start it again for a new link.";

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
  const blobs = options.blobs ?? options.agent?.blobs;
  if (!blobs) throw new Error("startWebServer needs an agent or a blob store.");
  const token = options.token ?? randomBytes(24).toString("base64url");
  const session = randomBytes(24).toString("base64url");
  let tokenSpent = false;
  const pages = new PageStore();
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
  const hasSession = (req: IncomingMessage) => safeEqual(readCookie(req, cookieName), session);
  // Commands run without asking are kept from this port (`sandbox.ts`); every Pi started from here on inherits it.
  process.env[SERVER_PORT_ENV] = String(port);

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
      return void receiveUpload(req, res, blobs);
    }
    if (req.method === "POST" && url.pathname === "/page") {
      if (!hasSession(req)) return void sendText(res, 401, "Not signed in to this Pi Desk server.");
      if (!allowedOrigins.has(req.headers.origin ?? "")) return void sendText(res, 403, "Forbidden: unexpected Origin header.");
      return void receivePage(req, res, pages);
    }
    if (req.method === "POST" && url.pathname === "/prefs") {
      if (!hasSession(req)) return void sendText(res, 401, "Not signed in to this Pi Desk server.");
      if (!allowedOrigins.has(req.headers.origin ?? "")) return void sendText(res, 403, "Forbidden: unexpected Origin header.");
      return void receivePref(req, res, options.prefsFile);
    }
    if (req.method !== "GET" && req.method !== "HEAD") return void sendText(res, 405, "Method not allowed.");

    // One-time token exchange: /?t=<token> sets the cookie and redirects to a
    // clean URL, so the token does not linger in the address bar or history.
    // The cookie holds the session value, not the token, and the token is
    // spent: the link opens the server once. A browser that is already signed
    // in and follows the link again is simply sent on.
    const offered = url.searchParams.get("t");
    if (offered !== null) {
      if (!hasSession(req)) {
        if (tokenSpent || !safeEqual(offered, token)) return void sendText(res, 403, tokenSpent && safeEqual(offered, token) ? LINK_USED : "Forbidden: wrong or expired link.");
        tokenSpent = true;
        res.setHeader("Set-Cookie", `${cookieName}=${session}; HttpOnly; SameSite=Strict; Path=/`);
      }
      res.writeHead(302, { Location: "/" });
      return void res.end();
    }
    if (!hasSession(req)) {
      return void sendText(res, 401, NOT_SIGNED_IN);
    }

    if (url.pathname === "/prefs") return void sendJson(res, 200, options.prefsFile ? readUiPrefs(options.prefsFile) : {});
    if (url.pathname.startsWith("/blob/")) return void serveBlob(blobs, url.pathname.slice("/blob/".length), req, res);
    if (url.pathname.startsWith("/page/")) return void servePage(pages, url.pathname.slice("/page/".length), req, res);
    if (url.pathname.startsWith("/kb/")) return void serveKbFile(options.kbRoot, url.pathname.slice("/kb/".length), req, res);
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
    wss.handleUpgrade(req, socket, head, (ws) => attachClient(ws, options));
  });

  return {
    url: `http://${BIND_HOST}:${port}/?t=${token}`,
    port,
    token,
    session,
    async close() {
      if (process.env[SERVER_PORT_ENV] === String(port)) delete process.env[SERVER_PORT_ENV];
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Thrown where a message needs a thread and the page is showing none. */
const NO_THREAD = "No thread is open. Choose one in the sidebar.";
const NO_SETTINGS = "This server keeps no settings.";
const NO_HUB = "This server runs one conversation only: it has no workspaces or threads.";

/**
 * Wire one browser socket. With a hub, the socket shows one thread at a time
 * and can move to another; without one it is tied to the single agent host.
 */
function attachClient(ws: WebSocket, options: WebServerOptions): void {
  const hub = options.hub;
  const send = (msg: ServerMsg) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  };

  /** The thread this page shows, its host, and the way to stop listening to it. */
  let threadId: string | null = null;
  let agent: AgentHost | null = hub ? null : (options.agent ?? null);
  let unsubscribe: () => void = () => undefined;

  const listen = (host: AgentHost) => {
    const subscription = host.subscribe(send);
    unsubscribe = subscription.unsubscribe;
    send(subscription.snapshot);
  };
  const sendHub = () => {
    if (hub) send({ kind: "hub", hub: hub.state(), current: threadId });
  };
  /** Move this page to another thread. Throws, and changes nothing, if the thread cannot be opened. */
  let closed = false;
  const show = (id: string) => {
    if (!hub) throw new Error(NO_HUB);
    // The page went away while its request was being worked on (a worktree takes a moment): nobody is there to show it to.
    if (closed) return;
    if (id === threadId) return;
    const host = hub.enter(id);
    unsubscribe();
    if (threadId !== null) hub.leave(threadId);
    threadId = id;
    agent = host;
    sendHub();
    listen(host);
  };

  /** Show no thread: what a page does when the thread it shows is archived and there is no other to go to. */
  const hide = () => {
    if (!hub || threadId === null) return;
    unsubscribe();
    unsubscribe = () => undefined;
    hub.leave(threadId);
    threadId = null;
    agent = null;
    sendHub();
  };

  let stopHub: () => void = () => undefined;
  let stopNavigation: () => void = () => undefined;
  if (hub) {
    const front = hub.front();
    try {
      if (front !== null) show(front);
    } catch {
      // The thread it would open on cannot be opened (its folder is gone): the page shows the list instead.
    }
    if (threadId === null) sendHub();
    // Only now: opening the thread changes the list, and the page's first word about it must name the thread it shows.
    const stopState = hub.subscribe((state) => send({ kind: "hub", hub: state, current: threadId }));
    stopHub = stopState;
    stopNavigation = hub.onNavigate((source, target) => {
      if (!closed && threadId === source) show(target);
    });
  } else if (agent) listen(agent);

  const close = () => {
    closed = true;
    unsubscribe();
    stopHub();
    stopNavigation();
    if (hub && threadId !== null) hub.leave(threadId);
    threadId = null;
    unsubscribe = () => undefined;
    stopHub = () => undefined;
  };
  ws.on("close", close);
  ws.on("error", close);

  const context: ClientContext = {
    options,
    send,
    show,
    hide,
    agent: () => {
      if (!agent) throw new Error(NO_THREAD);
      return agent;
    },
    threadId: () => threadId,
  };
  ws.on("message", (data, isBinary) => {
    const msg = isBinary ? null : parseClientMsg(data.toString());
    if (msg === null) return; // ignore anything that is not a valid intent
    if (msg.kind === "query") void answerQuery(msg.reqId, msg.query, context);
    else void handleClientMsg(msg, context);
  });
}

/** What handling one page's message needs to know about that page. */
interface ClientContext {
  options: WebServerOptions;
  send: (msg: ServerMsg) => void;
  show: (threadId: string) => void;
  hide: () => void;
  /** The host of the thread the page shows. Throws when it shows none. */
  agent: () => AgentHost;
  threadId: () => string | null;
}

/** The hub and the thread shown, for messages that are about a thread's place in the knowledge base. */
function hubAndThread(context: ClientContext): { hub: ThreadHub; threadId: string } {
  const hub = context.options.hub;
  if (!hub) throw new Error(NO_HUB);
  const threadId = context.threadId();
  if (threadId === null) throw new Error(NO_THREAD);
  return { hub, threadId };
}

/** A question from the page: exactly one `answer` goes back, whatever happens. */
async function answerQuery(reqId: string, query: Query, context: ClientContext): Promise<void> {
  const { options, send } = context;
  try {
    let data: unknown;
    switch (query.type) {
      // Questions about the session go to the agent host.
      case "sessions":
        data = await context.agent().listSessions();
        break;
      case "models":
        data = await context.agent().listModels();
        break;
      case "default_model":
        if (!options.settingsDir) throw new Error(NO_SETTINGS);
        data = defaultModelSetting(options.settingsDir);
        break;
      // Questions about workspaces, threads and the knowledge base go to the hub.
      case "overview": {
        const { hub, threadId } = hubAndThread(context);
        data = await hub.overview(threadId);
        break;
      }
      case "receipt": {
        const { hub, threadId } = hubAndThread(context);
        data = await hub.receipt(threadId);
        break;
      }
      case "artifacts": {
        if (!options.hub) throw new Error(NO_HUB);
        data = query.scope === "all" ? options.hub.artifacts() : options.hub.artifacts(hubAndThread(context).threadId);
        break;
      }
      case "artifact":
        if (!options.hub) throw new Error(NO_HUB);
        data = options.hub.artifactText(query.path);
        break;
      case "explainer":
        if (!options.hub) throw new Error(NO_HUB);
        data = query.rel === undefined ? options.hub.explainer(hubAndThread(context).threadId) : options.hub.explainer(undefined, query.rel);
        break;
      case "memory_places":
        if (!options.hub) throw new Error(NO_HUB);
        data = options.hub.memoryPlaces();
        break;
      case "archived_threads":
        if (!options.hub) throw new Error(NO_HUB);
        data = options.hub.archivedThreads(query.text);
        break;
      case "archived_conversation":
        if (!options.hub) throw new Error(NO_HUB);
        data = options.hub.archivedConversation(query.threadId);
        break;
      case "memory_file": {
        const { hub, threadId } = hubAndThread(context);
        data = hub.memoryText(threadId, query.path);
        break;
      }
      // Questions about files and code go to the reader of the thread shown.
      default: {
        const threadId = context.threadId();
        const reader = options.hub ? (threadId !== null ? options.hub.readerOf(threadId) : undefined) : options.reader;
        if (!reader) throw new Error("The reader is not available in this server.");
        if (query.type === "preview_image") {
          const blobs = options.blobs ?? options.agent?.blobs;
          if (!reader.readImage) throw new Error("Preview images are unavailable in this reader.");
          const image = blobs?.put(reader.readImage(query.path));
          if (!image) throw new Error("Preview image unavailable.");
          data = { ref: image.ref };
        } else {
          data = await reader.answer(query);
        }
      }
    }
    send({ kind: "answer", reqId, ok: true, data });
  } catch (err) {
    send({ kind: "answer", reqId, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}

/** In the app a folder is named by the app's dialog, never by the page. */
const USE_DIALOG = "Use the button: the app asks which folder.";
const NO_DIALOG = "There is no folder dialog here. Type the folder's path instead.";

async function handleClientMsg(msg: Exclude<ClientMsg, { kind: "query" }>, context: ClientContext): Promise<void> {
  const { options, send } = context;
  const { chooseFolder, hub } = options;
  if (msg.kind === "resync") {
    // The hub first: the page must know which thread the snapshot is of.
    if (hub) send({ kind: "hub", hub: hub.state(), current: context.threadId() });
    try {
      send(context.agent().snapshot());
    } catch {
      // No thread is shown: there is no conversation to send.
    }
    return;
  }
  const needHub = (): ThreadHub => {
    if (!hub) throw new Error(NO_HUB);
    return hub;
  };
  try {
    switch (msg.kind) {
      case "prompt": {
        const threadId = context.threadId();
        if (hub && threadId !== null) hub.prepareForPrompt(threadId);
        await context.agent().send(msg.text, msg.images ?? []);
        break;
      }
      case "queue_prompt": {
        const threadId = context.threadId();
        if (hub && threadId !== null) hub.prepareForPrompt(threadId);
        context.agent().enqueue(msg.text, msg.images ?? []);
        break;
      }
      case "unqueue_prompt":
        context.agent().unqueue(msg.id);
        break;
      case "send_queued_now":
        await context.agent().sendQueuedNow(msg.id);
        break;
      case "resume_queue":
        context.agent().resumeQueue();
        break;
      case "abort":
        await context.agent().abort();
        break;
      case "restart_agent":
        await context.agent().restart();
        break;
      case "permission":
        context.agent().answerPermission(msg.requestId, msg.choice);
        break;
      // With threads, a thread is its session: changing the session under it would leave two threads naming one file.
      case "new_session":
        if (hub) throw new Error("Start a new thread instead (⌘N): each thread has its own session.");
        await context.agent().newSession();
        break;
      case "switch_session":
        if (hub) throw new Error("Open the other thread in the sidebar instead: each thread has its own session.");
        await context.agent().switchSession(msg.path);
        break;
      case "set_model":
        await context.agent().setModel(msg.provider, msg.modelId);
        break;
      case "set_thinking":
        await context.agent().setThinkingLevel(msg.level);
        break;
      case "choose_folder": {
        if (!chooseFolder) throw new Error(NO_DIALOG);
        context.agent(); // there must be a conversation to add it to
        const threadId = context.threadId();
        chooseFolder(threadId === null ? undefined : `thread:${threadId}`);
        break;
      }
      case "add_folder":
        if (chooseFolder) throw new Error("Use the Add folder button: the app asks which folder.");
        if (hub) needHub().grantFolder(hubAndThread(context).threadId, msg.path, "write");
        else context.agent().addFolder(msg.path);
        break;
      case "remove_folder":
        if (hub) needHub().removeFolder(hubAndThread(context).threadId, msg.path);
        else context.agent().removeFolder(msg.path);
        break;
      case "set_permission_mode":
        context.agent().setPermissionMode(msg.mode);
        break;
      case "set_read_only_internet":
        context.agent().setReadOnlyInternet(msg.on);
        break;
      case "set_default_model":
        if (!context.options.settingsDir) throw new Error(NO_SETTINGS);
        if (defaultModelSetting(context.options.settingsDir).fromEnv) throw new Error("PI_DESK_DEFAULT_MODEL sets the default model. Unset it to choose one here.");
        writeDefaultModel(context.options.settingsDir, msg.model);
        break;
      case "set_read_anywhere":
        context.agent().setReadAnywhere(msg.on);
        break;

      case "open_thread":
        context.show(msg.threadId);
        break;
      case "create_thread":
        context.show(await needHub().createThread({ workspaceId: msg.workspaceId, title: msg.title, folders: msg.folders, ...(msg.memory ? { memory: msg.memory } : {}) }));
        break;
      case "set_thread_memory":
        needHub().setMemory(hubAndThread(context).threadId, msg.memory);
        break;
      case "rename_thread":
        needHub().renameThread(msg.threadId, msg.title);
        break;
      case "archive_thread": {
        // The thread this page shows may be archived too (it may be the only one): the page then shows none.
        // If the archive is refused (Pi is working in it), the page goes back to it.
        const shown = context.threadId() === msg.threadId;
        if (shown) context.hide();
        try {
          await needHub().archiveThread(msg.threadId);
        } catch (err) {
          if (shown) context.show(msg.threadId);
          throw err;
        }
        break;
      }
      case "drop_unused":
        await needHub().dropUnused(msg.threadId);
        break;
      case "restore_thread":
        needHub().restoreThread(msg.threadId);
        break;
      case "branch_thread":
        context.show(await needHub().branchThread(msg.threadId));
        break;
      case "intent_action": {
        const child = await needHub().intentAction(msg.threadId, msg.intent);
        if (child !== undefined) context.show(child);
        break;
      }
      case "mark_reviewed":
        needHub().markReviewed(msg.threadId);
        break;
      case "try_work":
        await needHub().tryWork(msg.threadId);
        break;
      case "set_folder_access":
        needHub().setFolderAccess(hubAndThread(context).threadId, msg.path, msg.access);
        break;
      case "create_workspace":
        // In the app a workspace begins with a folder chosen in the dialog. One made from a name alone would get
        // the knowledge base project of that name, and with it its notes, with no dialog at all.
        if (chooseFolder) throw new Error(USE_DIALOG);
        context.show(await needHub().openWorkspace(msg.folder, msg.name));
        break;
      case "rename_workspace":
        needHub().renameWorkspace(msg.workspaceId, msg.name);
        break;
      case "remove_workspace":
        needHub().removeWorkspace(msg.workspaceId);
        break;
      case "choose_workspace_folder":
        needHub();
        if (!chooseFolder) throw new Error(NO_DIALOG);
        chooseFolder(msg.workspaceId === undefined ? "new-workspace" : `workspace:${msg.workspaceId}`);
        break;
      case "add_workspace_folder":
        if (chooseFolder) throw new Error(USE_DIALOG);
        needHub().addWorkspaceFolder(msg.workspaceId, msg.path);
        break;
      case "remove_workspace_folder":
        needHub().removeWorkspaceFolder(msg.workspaceId, msg.path);
        break;
      case "build_narration": {
        const { hub: h, threadId } = hubAndThread(context);
        const built = await h.narrate(threadId);
        h.hostOf(threadId)?.notice("info", built.spoken === 0 ? "The explainer's narration was already up to date." : `Narration built: ${built.spoken} ${built.spoken === 1 ? "line" : "lines"} spoken with Kokoro (am_fenrir).`);
        break;
      }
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
      // Peer connections (WebRTC) are not something a policy here can close: browsers do not know a directive
      // for it. In the Mac app they are closed by a switch (`force-webrtc-ip-handling-policy` in `app/guards.ts`).
      "default-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
    );
  }
  res.writeHead(200);
  createReadStream(file).pipe(res);
}

/** Read one image from the request body into the blob store and answer with its reference. */
function receiveUpload(req: IncomingMessage, res: ServerResponse, blobs: BlobStore): void {
  readBody(req, res, MAX_IMAGE_BYTES, `The image is larger than ${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))} MB.`, (body) => {
    const ref = blobs.put(body);
    if (ref === null) return sendText(res, 415, "Not a PNG, JPEG, GIF or WebP image.");
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(ref));
  });
}

/** Keep the text of one page the reader previews, and answer with the address it is served at. */
function receivePage(req: IncomingMessage, res: ServerResponse, pages: PageStore): void {
  readBody(req, res, MAX_PAGE_BYTES, `The page is larger than ${Math.round(MAX_PAGE_BYTES / (1024 * 1024))} MB.`, (body) => {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ url: `/page/${pages.put(body)}` }));
  });
}

/** A page the reader previews, under the same lock as an `.html` artifact (see `KB_PAGE_CSP`). */
function servePage(pages: PageStore, id: string, req: IncomingMessage, res: ServerResponse): void {
  const page = isPageId(id) ? pages.get(id) : undefined;
  if (!page) return sendText(res, 404, "No such page. It may have been dropped to free memory.");
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Length": page.length, "Content-Security-Policy": KB_PAGE_CSP });
  res.end(req.method === "HEAD" ? undefined : page);
}

/** Read a request body of at most `max` bytes, then hand it to `done`. Anything larger or empty is answered here. */
function readBody(req: IncomingMessage, res: ServerResponse, max: number, tooLarge: string, done: (body: Buffer) => void): void {
  if (Number(req.headers["content-length"] ?? 0) > max) {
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
    if (size > max) {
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
    done(Buffer.concat(chunks));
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

/**
 * One picture, sound, video or page from the knowledge base. Only those kinds
 * (see `KB_MIME`), only files really inside it, and nothing a picture
 * carries may run: an SVG opened directly is shown with scripts off.
 * `Range` is honoured so that a video can be scrubbed.
 *
 * A page (`.html`: a mock, a design study) is the one kind that may run, and
 * only what is written in the file itself. `sandbox allow-scripts` gives it an
 * origin of its own, so it cannot read this server's cookie, call it, or touch
 * the app that frames it; `default-src 'none'` means it loads nothing from
 * anywhere, this server included, and has no way to send anything out
 * over HTTP. (A peer connection is closed by the Mac app's own switch, see
 * `app/guards.ts`; no policy directive for it exists in browsers.)
 */
const KB_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'; sandbox allow-scripts";
const KB_FILE_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

function serveKbFile(kbRoot: string | undefined, encoded: string, req: IncomingMessage, res: ServerResponse): void {
  let rel: string;
  try {
    rel = decodeURIComponent(encoded);
  } catch {
    return sendText(res, 400, "Bad request.");
  }
  const type = KB_MIME[extname(rel).toLowerCase()];
  const file = kbRoot === undefined || type === undefined || rel.startsWith("/") ? null : kbFile(kbRoot, rel);
  if (file === null || type === undefined) return sendText(res, 404, "Not found.");
  let size: number;
  try {
    size = statSync(file).size;
  } catch {
    return sendText(res, 404, "Not found."); // gone since it was looked up
  }
  const headers: Record<string, string | number> = {
    "Content-Type": type,
    "Accept-Ranges": "bytes",
    "Content-Security-Policy": extname(rel).toLowerCase() === KB_PAGE ? KB_PAGE_CSP : KB_FILE_CSP,
  };
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
  if (range && (range[1] !== "" || range[2] !== "") && size > 0) {
    // "a-b", "a-" (from a to the end) or "-n" (the last n bytes).
    const start = range[1] === "" ? Math.max(0, size - Number(range[2])) : Number(range[1]);
    const end = range[1] === "" || range[2] === "" ? size - 1 : Math.min(Number(range[2]), size - 1);
    if (start > end || start >= size) {
      res.writeHead(416, { "Content-Range": `bytes */${size}` });
      return void res.end();
    }
    res.writeHead(206, { ...headers, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": end - start + 1 });
    if (req.method === "HEAD") return void res.end();
    return void pipeFile(file, res, { start, end });
  }
  res.writeHead(200, { ...headers, "Content-Length": size });
  if (req.method === "HEAD") return void res.end();
  pipeFile(file, res);
}

/** Send a file's bytes. A file that goes away or cannot be read ends the response; it must not end the server. */
function pipeFile(file: string, res: ServerResponse, range?: { start: number; end: number }): void {
  const stream = createReadStream(file, range);
  stream.on("error", () => res.destroy());
  res.on("close", () => stream.destroy());
  stream.pipe(res);
}

const MAX_PREF_BYTES = 4096;

/** One view setting from the page: read the small JSON body, apply it, save. */
function receivePref(req: IncomingMessage, res: ServerResponse, file: string | undefined): void {
  let body = "";
  let refused = false;
  req.setEncoding("utf8");
  req.on("data", (chunk: string) => {
    if (refused) return;
    body += chunk;
    if (body.length > MAX_PREF_BYTES) {
      refused = true;
      res.setHeader("Connection", "close");
      sendText(res, 413, "Too large.");
    }
  });
  req.on("error", () => {
    if (!res.headersSent) sendText(res, 400, "The request was cut off.");
  });
  req.on("end", () => {
    if (refused) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return sendText(res, 400, "Expected JSON.");
    }
    if (file === undefined) return void sendJson(res, 200, {}); // nowhere to keep it: the page carries on without
    const next = applyUiPref(readUiPrefs(file), parsed);
    if (typeof next === "string") return sendText(res, 400, next);
    try {
      writeUiPrefs(file, next);
    } catch {
      return sendText(res, 500, "The setting could not be saved.");
    }
    sendJson(res, 200, next);
  });
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(value));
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
