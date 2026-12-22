/**
 * The lock-down rules of the app window, as plain functions. No Electron
 * imports here, so they are tested like any other code; `main.ts` applies them.
 *
 * The window is a browser whose only job is to show our own local server. The
 * rules follow from that: it may talk to that one address and nothing else,
 * it may not open other windows or be granted device permissions, and the page
 * gets none of Node's or Electron's powers.
 */

import { isObsidianNoteLink } from "../shared/obsidian.ts";

/** Is `url` on the server this window belongs to? `origin` is e.g. "http://127.0.0.1:4317". */
export function isOurServer(url: string, origin: string): boolean {
  try {
    const target = new URL(url);
    const ours = new URL(origin);
    // WebSocket URLs to the same host and port count: the UI's live connection is one.
    const scheme = target.protocol === "ws:" ? "http:" : target.protocol === "wss:" ? "https:" : target.protocol;
    return scheme === ours.protocol && target.host === ours.host;
  } catch {
    return false;
  }
}

/** May the window navigate (load a page) there? Only within our server. */
export function mayNavigate(url: string, origin: string | null): boolean {
  return origin !== null && isOurServer(url, origin);
}

/** Only web addresses and Obsidian note links may leave the app. */
export function mayOpenExternally(url: string): boolean {
  try {
    if (isObsidianNoteLink(url)) return true;
    const target = new URL(url);
    return (target.protocol === "http:" || target.protocol === "https:") && target.hostname !== "";
  } catch {
    return false;
  }
}

/**
 * May the page make this request at all? Our server, plus the browser's own
 * in-memory schemes: `data:` and `blob:` hold content the page already has,
 * `devtools:` is the built-in inspector, `about:` is the blank page.
 */
export function mayRequest(url: string, origin: string | null): boolean {
  if (/^(data|blob|devtools|about):/i.test(url)) return true;
  return origin !== null && isOurServer(url, origin);
}

/**
 * Chromium switches set before the app starts.
 *
 * Two hard stops, each enough alone:
 *  - `host-resolver-rules`: every host name maps to "not found", so the
 *    browser side of the app cannot reach any server by name, whatever
 *    feature asks. The loopback address is excluded: our server is there.
 *  - `proxy-server`: anything that is not loopback is sent to a proxy that
 *    does not exist (port 9 on this machine, the "discard" port, where nothing
 *    listens). That also covers a request made to a bare IP address, which
 *    needs no name looked up.
 * `force-webrtc-ip-handling-policy`: WebRTC sends UDP packets, which no proxy
 * setting covers. With this it may use only what goes through the proxy, and
 * the proxy is the dead one above, so a page (a served `.html` artifact, say)
 * cannot use it to send anything out.
 * The rest switch off background services that would otherwise try, including
 * crash reporting.
 *
 * None of this touches the agent: Pi runs in its own process and makes the
 * model calls from there.
 */
/** Where non-loopback traffic is pointed: a port on this machine where nothing listens. */
export const DEAD_PROXY = "127.0.0.1:9";

export const CHROMIUM_SWITCHES: ReadonlyArray<readonly [name: string, value?: string]> = [
  ["host-resolver-rules", "MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost"],
  ["proxy-server", DEAD_PROXY],
  ["proxy-bypass-list", "127.0.0.1;localhost"],
  ["force-webrtc-ip-handling-policy", "disable_non_proxied_udp"],
  ["disable-crash-reporter"],
  ["disable-breakpad"],
  ["disable-background-networking"],
  ["disable-component-update"],
  ["disable-domain-reliability"],
  ["disable-sync"],
  ["disable-client-side-phishing-detection"],
  ["no-pings"],
  ["no-first-run"],
];

/** `webPreferences` for every window. The page is plain web content: no Node, no preload script, its own process sandbox. */
export const WEB_PREFERENCES = {
  contextIsolation: true,
  sandbox: true,
  nodeIntegration: false,
  nodeIntegrationInWorker: false,
  nodeIntegrationInSubFrames: false,
  webviewTag: false,
  spellcheck: false,
  webSecurity: true,
  allowRunningInsecureContent: false,
} as const;

// ---- command line -------------------------------------------------------------

/**
 * The app's helper program, given the path of the app's main program.
 *
 * Both contain the same Node. The difference is in how macOS sees them: a
 * process started from the main program belongs to an app with a Dock icon, so
 * anything in it that touches the Mac's window system (Pi does, for the
 * clipboard) is listed as a second app whose icon bounces for ever. The helper
 * is marked as a background-only program (`LSUIElement`), which is why Electron
 * itself runs its child processes on it.
 *
 *   <X>.app/Contents/MacOS/<Name>  ->  <X>.app/Contents/Frameworks/<Name> Helper.app/Contents/MacOS/<Name> Helper
 *
 * Null when the path is not inside an app bundle.
 */
export function helperBinary(mainBinary: string): string | null {
  const match = /^(.*\.app)\/Contents\/MacOS\/([^/]+)$/.exec(mainBinary);
  return match ? `${match[1]}/Contents/Frameworks/${match[2]} Helper.app/Contents/MacOS/${match[2]} Helper` : null;
}

export interface AppArgs {
  /** Folder to open at launch; none means "ask". */
  project?: string;
  /** The `node` binary to run the server with (the launcher passes its own). */
  node?: string;
  /** Replay the recording instead of running Pi. */
  demo: boolean;
  /** Start with a new session instead of reopening the project's last one. */
  fresh: boolean;
  /** Run the built-in self-check, write its report to this file, and quit. */
  selfCheck?: string;
}

/** Read our own flags from the app's command line, ignoring everything else (Chromium adds its own). */
export function parseAppArgs(argv: readonly string[]): AppArgs {
  const valueOf = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    const value = index === -1 ? undefined : argv[index + 1];
    return value !== undefined && !value.startsWith("--") ? value : undefined;
  };
  const project = valueOf("--project");
  const node = valueOf("--node");
  const selfCheck = valueOf("--self-check");
  return {
    demo: argv.includes("--demo"),
    fresh: argv.includes("--new"),
    ...(project !== undefined ? { project } : {}),
    ...(node !== undefined ? { node } : {}),
    ...(selfCheck !== undefined ? { selfCheck } : {}),
  };
}
