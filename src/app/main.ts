/**
 * The Mac app: Electron's main process.
 *
 * It does four things and nothing else:
 *   1. starts the Pi Desk server for a project folder, as a child process;
 *   2. opens one window on that server, locked down (see `guards.ts`);
 *   3. provides the menu: open a folder, open a recent one, the usual Mac items;
 *   4. shuts the server down when the window goes away.
 *
 * Everything the app *is* — the conversation, the permission gate, later the
 * reader — lives in the server and the page. Java analogy: this is the
 * launcher and the servlet container; the application is deployed into it.
 */
import { appendFileSync, chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BrowserWindow, Menu, app, dialog, screen, session, shell } from "electron";
import type { MenuItemConstructorOptions, OpenDialogOptions, Session } from "electron";
import { resolvePiCli } from "../server/pi-launch.ts";
import { projectFolderProblem } from "../server/startup.ts";
import { CHROMIUM_SWITCHES, WEB_PREFERENCES, helperBinary, mayNavigate, mayOpenExternally, mayRequest, parseAppArgs } from "./guards.ts";
import { imageDialogOptions, installImagePicker } from "./image-picker.ts";
import { loadAppState, saveAppState, usablePlace } from "./app-state.ts";
import type { AppState } from "./app-state.ts";
import { STEP_LABEL, isSourceCheckout, relaunchArgs, runStep, staleSteps } from "./dev-refresh.ts";
import { addRecent, loadRecents, saveRecents } from "./recents.ts";
import { runSelfCheck } from "./self-check.ts";
import { ServerStartError, startServer } from "./server-process.ts";
import { loginShellPath, mergePaths } from "./shell-path.ts";
import { signInScript } from "./sign-in.ts";
import type { RunningServer } from "./server-process.ts";

const args = parseAppArgs(process.argv);
const checking = args.selfCheck !== undefined;
const ICON = fileURLToPath(new URL("../../assets/icon.png", import.meta.url));
/** The folder the app's code is in: this repository, or the downloaded app's own copy. */
const ROOT = fileURLToPath(new URL("../..", import.meta.url));

// These must be set before Electron finishes starting.
app.setName("Pi Desk");
for (const [name, value] of CHROMIUM_SWITCHES) app.commandLine.appendSwitch(name, value);
app.enableSandbox();
if (checking) app.dock?.hide();
// With a state folder of its own (the checks, `npm run try`), the window's data and the log are in it too:
// nothing of the Pi Desk you use is read or written.
const ownState = process.env["PI_DESK_STATE_DIR"];
if (ownState) {
  app.setPath("userData", join(ownState, "app"));
  app.setAppLogsPath(join(ownState, "logs"));
}

let win: BrowserWindow | null = null;
let server: RunningServer | null = null;
/** Address of the server the window belongs to; the lock-down rules compare against it. */
let origin: string | null = null;
let quitting = false;

const recentsFile = () => join(app.getPath("userData"), "recent-projects.json");
/** The project and window place to come back to (see `app-state.ts`). The self-check neither reads nor writes it. */
const appStateFile = () => join(app.getPath("userData"), "app-state.json");
function rememberApp(change: Partial<AppState>): void {
  if (checking) return;
  try {
    saveAppState(appStateFile(), { ...loadAppState(appStateFile()), ...change });
  } catch {
    // Not remembering where you were must not stop the app.
  }
}
/** Where Pi Desk keeps what it remembers. The checks point it at a temporary folder. */
const stateDirectory = () => process.env["PI_DESK_STATE_DIR"] || app.getPath("userData");
/** Pi's working folder for conversations that have no project. It stays empty: work happens in folders added later. */
const homeBase = () => join(stateDirectory(), "conversations");
/** Is the server that is running one for a conversation without a project? */
let withoutProject = false;
const logFile = () => join(app.getPath("logs"), "server.log");

// ---- lock-down, applied to every page the app ever creates --------------------

app.on("web-contents-created", (_event, contents) => {
  // No page gets a second window. Allowed links open in the browser or Obsidian instead.
  // (Served artifacts sit in a frame that cannot open windows.)
  contents.setWindowOpenHandler(({ url }) => {
    if (!checking && win !== null && contents === win.webContents && mayOpenExternally(url)) void shell.openExternal(url).catch(() => undefined);
    return { action: "deny" };
  });
  contents.on("will-navigate", (details) => {
    if (!mayNavigate(details.url, origin)) details.preventDefault();
  });
  contents.on("will-redirect", (details) => {
    if (!mayNavigate(details.url, origin)) details.preventDefault();
  });
  contents.on("will-attach-webview", (event) => event.preventDefault());
});

// Every browser session the app ever has, not only the window's: a request to
// anywhere but our own server is cancelled before it is made. Nothing in this
// app uses another session; this is so that nothing can start to, unnoticed.
app.on("session-created", (created) => {
  created.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !mayRequest(details.url, origin) }));
  created.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
});

function makeSession(): Session {
  // No "persist:" prefix: cookies and cache live in memory and end with the app.
  const ses = session.fromPartition(`pi-desk-${process.pid}`);
  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  ses.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !mayRequest(details.url, origin) }));
  return ses;
}

// ---- window -------------------------------------------------------------------

const page = (body: string) =>
  `data:text/html;charset=utf-8,${encodeURIComponent(
    `<meta charset="utf-8"><body style="margin:0;height:100vh;display:grid;place-items:center;background:#16161a;color:#8d8b93;font:14px ui-monospace,Menlo,monospace">${body}</body>`,
  )}`;

/** Set by the self-check, which cannot click through a real dialog: it answers in the dialog's place. */
let dialogStandIn: ((options: OpenDialogOptions) => string[]) | null = null;

/** The "attach images" dialog. It always starts at the Desktop, where screenshots are saved. */
async function chooseImages(multiple: boolean): Promise<string[]> {
  const options = imageDialogOptions(app.getPath("desktop"), multiple);
  if (dialogStandIn) return dialogStandIn(options);
  if (!win) return [];
  const result = await dialog.showOpenDialog(win, options);
  return result.canceled ? [] : result.filePaths;
}

const MIN_SIZE = { width: 640, height: 480 };

function createWindow(ses: Session): BrowserWindow {
  // Where the window was when the app last quit, if that is still on a screen.
  const place = checking ? null : usablePlace(loadAppState(appStateFile()).window, screen.getAllDisplays().map((display) => display.workArea), MIN_SIZE);
  const window = new BrowserWindow({
    ...(place ? { x: place.x, y: place.y, width: place.width, height: place.height } : { width: 1280, height: 860 }),
    minWidth: MIN_SIZE.width,
    minHeight: MIN_SIZE.height,
    show: false,
    title: "Pi Desk",
    backgroundColor: "#16161a",
    webPreferences: { ...WEB_PREFERENCES, session: ses },
  });
  installImagePicker(window, chooseImages, (line) => appendFileSync(logFile(), `${line}\n`));
  // The window title is ours (the project); the page's <title> does not replace it.
  window.on("page-title-updated", (event) => event.preventDefault());
  if (place?.maximized) window.maximize();
  window.on("close", () => rememberApp({ window: { ...window.getNormalBounds(), ...(window.isMaximized() ? { maximized: true } : {}) } }));
  window.on("closed", () => {
    win = null;
  });
  if (!checking) {
    window.once("ready-to-show", () => {
      window.show();
      // Started from a terminal, the app would otherwise open behind the terminal window.
      app.focus({ steal: true });
    });
  }
  return window;
}

// ---- projects -----------------------------------------------------------------

/** Start a server for `dir` and point the window at it. Returns false if that folder could not be opened. */
async function openProject(dir: string, noFolder = false): Promise<boolean> {
  if (!win) return false;
  const problem = noFolder ? null : projectFolderProblem(dir, homedir());
  if (problem) return report("Pi Desk cannot use that folder", problem);
  // The folder for conversations without a project is Pi Desk's own; it is made on first use.
  // (It must exist before the server starts: a process cannot be started in a folder that is not there.)
  if (noFolder) mkdirSync(dir, { recursive: true });

  const previous = server;
  server = null;
  origin = null;
  await win.loadURL(page(noFolder ? "Starting Pi Desk…" : `Starting Pi Desk for ${escapeHtml(basename(dir))}…`));
  await previous?.stop();

  let started: RunningServer;
  try {
    started = await startServer({
      projectDir: dir,
      node: args.node,
      demo: args.demo,
      fresh: args.fresh,
      noFolder,
      stateDir: stateDirectory(),
      onChooseFolder: (purpose) => void addFolderFromDialog(purpose),
      onOutput: log,
    });
  } catch (err) {
    await win?.loadURL(page("No project open. Choose File → Open Folder… (⌘O)."));
    return report("Pi Desk could not start", err instanceof ServerStartError ? err.message : String(err));
  }
  if (!win) {
    await started.stop();
    return false;
  }

  server = started;
  origin = new URL(started.url).origin;
  void started.exited.then(() => onServerExit(started));
  await win.loadURL(started.url); // the token in this address becomes a cookie, then the server redirects to "/"
  withoutProject = noFolder;
  win.setTitle(noFolder ? "Pi Desk" : `${basename(started.projectDir)} — Pi Desk`);
  win.setRepresentedFilename(noFolder ? "" : started.projectDir);
  rememberApp({ project: noFolder ? null : started.projectDir });
  if (!checking && !noFolder) {
    saveRecents(recentsFile(), addRecent(loadRecents(recentsFile()), started.projectDir));
    buildMenu();
  }
  return true;
}

/** Set by the self-check, which cannot click through a real dialog: it names the folder in the dialog's place. */
let folderStandIn: (() => string | null) | null = null;

/**
 * "Add folder": the Mac's folder dialog, then the choice goes to the server.
 * The page can ask for this dialog but never names the folder itself, so
 * nothing a page does can add a folder you did not pick.
 */
async function addFolderFromDialog(purpose?: string): Promise<void> {
  if (!win || !server) return;
  const target = server;
  let chosen: string | null | undefined;
  if (folderStandIn) chosen = folderStandIn();
  else {
    // The same dialog serves three requests; the server says which, and gets its own words back with the answer.
    const forWorkspace = purpose?.startsWith("workspace:") === true;
    const newWorkspace = purpose === "new-workspace";
    const result = await dialog.showOpenDialog(win, {
      title: newWorkspace ? "Open project" : forWorkspace ? "Link a folder to this project" : "Add a folder to this conversation",
      message: newWorkspace
        ? "Choose a project folder to start a fresh thread. Existing conversations stay where they are."
        : forWorkspace
          ? "Choose a folder (a repository) that threads of this workspace may use."
          : "Choose a folder Pi may work in. You can add more, or remove it, at any time.",
      buttonLabel: newWorkspace ? "Open" : "Add",
      properties: ["openDirectory", "createDirectory"],
    });
    chosen = result.canceled ? null : result.filePaths[0];
  }
  if (chosen && server === target) target.addFolder(chosen, purpose);
}

async function chooseFolder(): Promise<void> {
  if (!win) return;
  const result = await dialog.showOpenDialog(win, {
    title: "Open a project folder",
    message: "Choose the project folder Pi should work in.",
    buttonLabel: "Open",
    properties: ["openDirectory", "createDirectory"],
  });
  const dir = result.filePaths[0];
  if (!result.canceled && dir !== undefined) await switchTo(dir);
}

/** Open another project in this window, after asking: a run in the current one would be stopped. */
async function switchTo(dir: string): Promise<void> {
  if (!win) return;
  if (server && server.projectDir !== dir) {
    const { response } = await dialog.showMessageBox(win, {
      type: "question",
      message: withoutProject ? `Leave this conversation and open ${basename(dir)}?` : `Close ${basename(server.projectDir)} and open ${basename(dir)}?`,
      detail: "If Pi is working in the current project, it will be stopped.",
      buttons: ["Open", "Cancel"],
      defaultId: 0,
      cancelId: 1,
    });
    if (response !== 0) return;
  }
  await openProject(dir);
}

function onServerExit(which: RunningServer): void {
  if (server !== which || quitting) return; // replaced by another project, or we are leaving anyway
  server = null;
  origin = null;
  void win?.loadURL(page("The Pi Desk server stopped. Choose File → Open Folder… (⌘O) to start again."));
  if (!checking && win) {
    void dialog.showMessageBox(win, { type: "error", message: "The Pi Desk server stopped unexpectedly.", detail: `The log is at ${logFile()}.` });
  }
}

// ---- menu ---------------------------------------------------------------------

function buildMenu(): void {
  const recents = loadRecents(recentsFile());
  const openRecent: MenuItemConstructorOptions[] =
    recents.length === 0
      ? [{ label: "No Recent Projects", enabled: false }]
      : [
          ...recents.map((dir): MenuItemConstructorOptions => ({ label: dir.replace(homedir(), "~"), click: () => void switchTo(dir) })),
          { type: "separator" },
          {
            label: "Clear Menu",
            click: () => {
              saveRecents(recentsFile(), []);
              buildMenu();
            },
          },
        ];
  const template: MenuItemConstructorOptions[] = [
    { role: "appMenu" },
    {
      label: "File",
      submenu: [
        { label: "Add Folder to Conversation…", accelerator: "CmdOrCtrl+Shift+O", click: () => void addFolderFromDialog() },
        { type: "separator" },
        { label: "Open Folder…", accelerator: "CmdOrCtrl+O", click: () => void chooseFolder() },
        { label: "Open Recent", submenu: openRecent },
        { label: "Conversation Without a Folder", click: () => void openProject(homeBase(), true) },
        { type: "separator" },
        { role: "close" },
      ],
    },
    { role: "editMenu" }, // copy, paste and select-all in the prompt box come from here
    {
      label: "View",
      submenu: [
        { role: "reload" },
        { label: "Restart Pi Desk", accelerator: "CmdOrCtrl+Shift+R", click: () => void restartApp() },
        { role: "toggleDevTools" }, { type: "separator" }, { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, { type: "separator" }, { role: "togglefullscreen" }],
    },
    { role: "windowMenu" },
    {
      role: "help",
      submenu: [
        { label: "Sign In to a Model Provider…", click: () => void openSignIn() },
        { type: "separator" },
        { label: "Show Server Log in Finder", click: () => shell.showItemInFolder(logFile()) },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/** Open Terminal on Pi's own sign-in, using the Pi inside this app (see `sign-in.ts`). */
async function openSignIn(): Promise<void> {
  try {
    const node = nodeForChildren();
    const script = join(app.getPath("temp"), "Pi Desk sign-in.command");
    writeFileSync(script, signInScript(node, resolvePiCli(), args.node === undefined), { mode: 0o700 });
    chmodSync(script, 0o700);
    const problem = await shell.openPath(script); // a .command file opens in Terminal
    if (problem) report("Could not open Terminal", problem);
  } catch (err) {
    report("Could not start the sign-in", String(err));
  }
}

// ---- restart and refresh --------------------------------------------------------

/**
 * Quit and start again with the same arguments: the app, the server and the page all
 * load afresh, and the app reopens the project and thread you were on. Run from the
 * repository, the start brings packages and the page up to date first (`dev-refresh.ts`).
 */
async function restartApp(): Promise<void> {
  if (win) {
    const { response } = await dialog.showMessageBox(win, {
      type: "question",
      message: "Restart Pi Desk?",
      detail: "It opens again on the thread you are on. If Pi is working, it will be stopped.",
      buttons: ["Restart", "Cancel"],
      defaultId: 0,
      cancelId: 1,
    });
    if (response !== 0) return;
  }
  app.relaunch({ args: relaunchArgs(process.argv.slice(1)) });
  app.quit(); // "before-quit" stops the server (and Pi) first
}

/** Run from the repository: install changed packages and rebuild a stale page before the server starts. */
async function refreshSources(window: BrowserWindow): Promise<void> {
  if (!isSourceCheckout(ROOT)) return;
  for (const step of staleSteps(ROOT)) {
    await window.loadURL(page(STEP_LABEL[step]));
    log(`${STEP_LABEL[step]}\n`);
    const result = await runStep(step, ROOT, nodeForChildren(), args.node === undefined);
    log(result.output);
    if (!result.ok) {
      report("Pi Desk could not bring itself up to date", `${STEP_LABEL[step]} failed; Pi Desk starts on what was there before.\n\n${result.output.slice(-1500)}`);
      return;
    }
  }
}

// ---- small things -------------------------------------------------------------

/** The Node that child programs run on: the launcher's, else the app's own helper in plain-Node mode. */
function nodeForChildren(): string {
  const helper = helperBinary(process.execPath);
  return args.node ?? (helper !== null && existsSync(helper) ? helper : process.execPath);
}

async function stopServer(): Promise<void> {
  const leaving = server;
  server = null;
  await leaving?.stop();
}

function log(text: string): void {
  try {
    appendFileSync(logFile(), text);
  } catch {
    // A log that cannot be written must not stop the app.
  }
}

/** Tell the user about a problem (or, during a self-check, the terminal). Always returns false. */
function report(title: string, detail: string): false {
  if (checking) console.error(`${title}: ${detail}`);
  else dialog.showErrorBox(title, detail);
  return false;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);
}

// ---- lifecycle ----------------------------------------------------------------

app.on("window-all-closed", () => app.quit());
app.on("before-quit", (event) => {
  if (quitting || !server) return;
  // Hold the quit until the server (and with it, Pi) has shut down cleanly.
  event.preventDefault();
  quitting = true;
  const leaving = server;
  server = null;
  void leaving.stop().finally(() => app.quit());
});

/**
 * Everything that needs the app to be "ready". This must not be awaited at the
 * top level of the file: Electron finishes loading this module *before* it
 * fires "ready", so a top-level `await app.whenReady()` would wait for an
 * event that is itself waiting for the file to finish. (Java analogy: a static
 * initializer blocking on something that only starts once the class is loaded.)
 */
async function start(): Promise<void> {
  mkdirSync(app.getPath("logs"), { recursive: true });
  writeFileSync(logFile(), `Pi Desk ${app.getVersion()} started ${new Date().toISOString()}\n`);
  // Opened from the Dock or Finder (no `--node` from the launcher): take the PATH your shell sets up,
  // so the commands Pi runs find the same tools they would in Terminal. See `shell-path.ts`.
  if (args.node === undefined) {
    const fromShell = loginShellPath();
    if (fromShell !== null) process.env["PATH"] = mergePaths(fromShell, process.env["PATH"]);
    log(fromShell !== null ? "PATH taken from the login shell.\n" : "Could not read the login shell's PATH; keeping the app's own.\n");
  }
  if (existsSync(ICON) && !checking) app.dock?.setIcon(ICON);
  buildMenu();

  const ses = makeSession();
  win = createWindow(ses);
  const window = win;
  if (!checking) await refreshSources(window);

  /** Run the self-check against whatever was opened, write the report and quit. */
  async function finishSelfCheck(opened: boolean): Promise<void> {
    const reportFile = args.selfCheck ?? "";
    const hooks = {
      origin: () => origin,
      openProject,
      desktopDir: () => app.getPath("desktop"),
      serverPid: () => server?.pid ?? null,
      withoutProject: () => withoutProject,
      answerFolderDialog: (answer: (() => string | null) | null) => void (folderStandIn = answer),
      answerImageDialog: (answer: ((options: OpenDialogOptions) => string[]) | null) => void (dialogStandIn = answer),
    };
    const passed = opened && (await runSelfCheck(window, ses, hooks, reportFile, reportFile.replace(/\.json$/, ".png")));
    quitting = true;
    await stopServer();
    app.exit(passed ? 0 : 1);
  }

  if (args.project !== undefined) {
    const opened = await openProject(args.project);
    if (checking) await finishSelfCheck(opened);
  } else {
    // Opened without a project (from the Dock or Finder): back to the project that was open when the app last
    // quit, if it is still there; otherwise straight to a conversation. No dialog. A folder can be added at any
    // point, from under the message box or the File menu.
    const last = checking ? undefined : loadAppState(appStateFile()).project;
    const reopen = typeof last === "string" && existsSync(last) && projectFolderProblem(last, homedir()) === null;
    const opened = (reopen && (await openProject(last))) || (await openProject(homeBase(), true));
    if (checking) await finishSelfCheck(opened);
  }
}

void app.whenReady().then(start);
