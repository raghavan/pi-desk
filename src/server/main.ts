/**
 * Entry point: parse flags, start the agent host and the web server, and shut
 * both down cleanly on Ctrl+C.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { INSTALL_ROOT } from "../pi-extension/sandbox.ts";
import { permissionsFileIn, readPermissionSettings } from "../pi-extension/permission-settings.ts";
import { AgentHost } from "./agent-host.ts";
import { BlobStore } from "./blob-store.ts";
import { FolderStore, stateDir } from "./folder-store.ts";
import { resolveKbRoot } from "./knowledge.ts";
import { hasParent, onParentGone, onParentMessage, tellParent } from "./parent-link.ts";
import { buildDemoLaunch, buildPiLaunch, findDefaultModel, findSecretsFile } from "./pi-launch.ts";
import { commitOf } from "./receipt.ts";
import { ReaderService } from "./reader/reader-service.ts";
import { openInBrowser, projectFolderProblem } from "./startup.ts";
import { ThreadHub } from "./thread-hub.ts";
import type { HostSpec } from "./thread-hub.ts";
import { startWebServer } from "./web-server.ts";
import type { RunningWebServer } from "./web-server.ts";
import { WorkspaceStore } from "./workspace-store.ts";

const DEFAULT_PORT = 4317;

const { values } = parseArgs({
  allowNegative: true, // so `--no-open` works
  options: {
    dev: { type: "boolean", default: false },
    port: { type: "string" },
    project: { type: "string" },
    ephemeral: { type: "boolean", default: false },
    demo: { type: "boolean", default: false },
    new: { type: "boolean", default: false },
    "without-folder": { type: "boolean", default: false },
    open: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (values.help) {
  console.log(`Pi Desk — local web UI for the Pi coding agent

Usage: pi-desk                  open the Mac app for the folder you are in
       pi-desk --browser [options]   run the server here and use a browser tab instead
       npm start -- [options]        the same server, from the Pi Desk folder

The app takes --project <dir>, --new and --demo. The options below are for the browser form.

  --project <dir>   Folder the agent works in (default: current directory)
  --port <n>        Port on 127.0.0.1 (default: ${DEFAULT_PORT}, or a free one if that is taken)
  --open            Open the page in your browser (the pi-desk command does this; --no-open turns it off)
  --new             Start with a new session instead of reopening the last one
  --ephemeral       Do not save the session to disk
  --demo            Replay a recording instead of running Pi (no model, no tools)
  --without-folder  The conversation has no project: --project is Pi Desk's own folder, and folders are added later
  --dev             Serve the UI with hot reload (same as "npm run dev")
`);
  process.exit(0);
}

const port = values.port === undefined ? Number(process.env["PORT"] ?? DEFAULT_PORT) : Number(values.port);
if (!Number.isInteger(port) || port < 0 || port > 65535) fail(`Invalid port: ${values.port}`);

const projectDir = resolve(values.project ?? process.cwd());
// Without a project the conversation lives in Pi Desk's own folder, which is made on first use.
if (values["without-folder"]) mkdirSync(projectDir, { recursive: true });
if (!existsSync(projectDir) || !statSync(projectDir).isDirectory()) fail(`Project folder not found: ${projectDir}`);
const problem = projectFolderProblem(projectDir, homedir());
if (problem) fail(problem);

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

// The lists of added folders, for the permission gates inside Pi. In a private folder of its own, removed on exit.
const foldersDir = mkdtempSync(join(tmpdir(), "pi-desk-folders-"));

/**
 * Two shapes of server.
 *
 *  - The usual one has a hub: workspaces, threads, and one Pi per open thread.
 *  - The recording (`--demo`) and a throwaway run (`--ephemeral`) are one
 *    conversation that is not to be remembered, so they have no hub and
 *    nothing of them is written to the list of threads.
 */
const single = values.demo || values.ephemeral;
const permissionsFile = permissionsFileIn(stateDir());

let reader: ReaderService | null = null;
let agent: AgentHost | null = null;
let hub: ThreadHub | null = null;
const blobs = new BlobStore();
const kbRoot = resolveKbRoot(stateDir());
// Read at every launch, so a change to settings.json applies to the next new conversation without a restart.
const launchSettings = (): { defaultModel?: string; webSearchKeys?: string } => {
  const model = findDefaultModel(dirname(permissionsFile));
  const secrets = findSecretsFile(dirname(permissionsFile));
  return { ...(model ? { defaultModel: model } : {}), ...(secrets ? { webSearchKeys: secrets } : {}) };
};

if (single) {
  const only = new ReaderService(projectDir);
  reader = only;
  agent = new AgentHost({
    projectDir,
    blobs,
    noFolder: values["without-folder"],
    folderDialog: hasParent(),
    foldersFile: join(foldersDir, "folders.json"),
    onFolders: (folders) => only.setFolders(folders),
    // The permission settings. The recording has no gate to read them.
    ...(values.demo ? {} : { permissionsFile }),
    launch: (resumeSessionFile) =>
      values.demo ? buildDemoLaunch() : buildPiLaunch({ ephemeral: values.ephemeral, continueLast: !values.new, ...launchSettings(), ...(resumeSessionFile !== undefined ? { resumeSessionFile } : {}) }),
  });
} else {
  const makeHost = (spec: HostSpec): AgentHost =>
    new AgentHost({
      projectDir: spec.projectDir,
      // The mode and "read-only internet" are the thread's own.
      threadKey: spec.threadId,
      threadTool: spec.threadTool,
      blobs,
      noFolder: spec.noFolder,
      folderDialog: hasParent(),
      foldersFile: spec.foldersFile,
      folderStore: spec.folderStore,
      readOnlyFolders: spec.readOnlyFolders,
      sealedFolders: spec.sealedFolders,
      onFolders: spec.onFolders,
      memory: spec.memory,
      intentNote: spec.intentNote,
      onIntent: spec.onIntent,
      permissionsFile,
      // A thread resumes its own session and nothing else: never "the folder's last one", which may be another thread's.
      launch: (resumeSessionFile) => {
        const resume = resumeSessionFile ?? spec.sessionFile();
        return buildPiLaunch({ ephemeral: false, continueLast: false, threadTools: true, kbRoot, ...launchSettings(), ...(resume !== undefined ? { resumeSessionFile: resume } : {}) });
      },
    });
  const hubOptions = {
    // Both beside the permission settings, in the one folder that is sealed against Pi's file tools and its
    // sandboxed commands: a thread must not be able to give itself folders, or name the program narration runs.
    store: new WorkspaceStore(join(dirname(permissionsFile), "workspaces.json")),
    kbRoot,
    stateDir: dirname(permissionsFile),
    // Where the app starts conversations that have no folder; the same place whichever folder this server was started in.
    conversationsDir: values["without-folder"] ? projectDir : join(stateDir(), "conversations"),
    foldersDir,
    // Read now: what is merged later is not what this server runs.
    own: commitOf(INSTALL_ROOT).then((commit) => (commit === undefined ? undefined : { folder: INSTALL_ROOT, commit })),
    folderDialog: hasParent(),
    makeHost,
    makeReader: (dir: string, sealed: () => readonly string[]) => {
      const made = new ReaderService(dir);
      // With "read anywhere" on, the reader opens what Pi's reading tools may open, and nothing they may not:
      // not Pi Desk's own files, and not the knowledge base's `traces` folders the thread's gate keeps closed.
      made.files.setOutside(() => ({ on: readPermissionSettings(permissionsFile, dir).readAnywhere, sealed: [dirname(permissionsFile), foldersDir, ...sealed()] }));
      return made;
    },
    // Folders added to a session before threads existed come along when the session is taken in as a thread.
    legacyFolders: (sessionId: string) => new FolderStore().load(sessionId),
  };
  try {
    hub = new ThreadHub(hubOptions);
  } catch (err) {
    // The list of threads is there but could not be read. It is left as it is: starting empty would write over it.
    fail(`Pi Desk could not read its list of threads: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// Registered before anything is started or announced: a stop request that
// arrives a moment after "ready" must find its handler in place, or the
// process would be killed outright and skip the clean shutdown of Pi.
let shuttingDown = false;
let stopWeb: (() => Promise<void>) | null = null;
let stopReader: (() => Promise<void>) | null = null;
/**
 * The longest a shutdown may take. Stopping a Pi escalates on its own (stdin closed, then SIGTERM, then SIGKILL,
 * about 13 s at most), so this is only reached when something else hangs; the process then leaves anyway.
 */
const SHUTDOWN_LIMIT_MS = 20_000;
async function shutdown(code = 0): Promise<void> {
  if (shuttingDown) process.exit(1); // second Ctrl+C: leave immediately
  shuttingDown = true;
  const leave = (exitCode: number): never => {
    rmSync(foldersDir, { recursive: true, force: true });
    process.exit(exitCode);
  };
  setTimeout(() => {
    console.error("Pi Desk did not shut down in time and is leaving now. A Pi process may be left running.");
    leave(1);
  }, SHUTDOWN_LIMIT_MS);
  // `stop()` of a host or the hub resolves when its Pi processes are gone, not merely told to go: exiting
  // before that would cancel the timers that kill a Pi which does not leave on its own, and orphan it.
  await Promise.allSettled([agent?.stop(), hub?.stop(), stopWeb?.(), stopReader?.()]);
  leave(code);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
// The terminal Pi Desk was started in was closed: the same clean shutdown, not Node's default of dying at once.
process.on("SIGHUP", () => void shutdown());
onParentGone(() => void shutdown());
// A thread this server held is free for another window once the process is gone, whichever way it went.
process.on("exit", () => hub?.releaseLocks());
// An error nothing caught. A rejected promise nobody waited for is written down, and the server goes on: one
// thread's stray failure must not stop the others. An exception leaves the process in a state nobody can vouch
// for, so it is written down and the server shuts down cleanly (Pi processes stopped) with a failure code.
process.on("unhandledRejection", (reason) => console.error("[pi-desk] a promise was rejected and nothing handled it:", reason));
process.on("uncaughtException", (err) => {
  console.error("[pi-desk] unexpected error, shutting down:", err);
  void shutdown(1);
});

// Decide which thread the window opens on before any page can connect. After the handlers above: listing old
// sessions takes a moment, and a stop request in that moment must still be honoured.
if (hub) {
  try {
    await hub.init({ projectDir, noFolder: values["without-folder"], fresh: values.new });
  } catch (err) {
    fail(`Pi Desk could not open its list of threads: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// Started by the app, "Add folder" is the app's dialog; the chosen folder comes back over the same link,
// with the words the server sent along saying what it was for.
const chooseFolder = hasParent() ? (purpose?: string) => tellParent({ type: "choose-folder", ...(purpose !== undefined ? { purpose } : {}) }) : undefined;
onParentMessage(async (message) => {
  const purpose = message.purpose ?? "";
  const threadId = purpose.startsWith("thread:") ? purpose.slice("thread:".length) : null;
  // The conversation the folder was asked for; from the File menu, the one in front.
  const target = hub ? hub.hostOf(threadId ?? hub.front() ?? "") : agent;
  try {
    if (hub && purpose === "new-workspace") await hub.openWorkspaceFromDialog(message.path);
    else if (hub && purpose.startsWith("workspace:")) hub.addWorkspaceFolder(purpose.slice("workspace:".length), message.path);
    // A thread's folder is the thread's: added even while its Pi is asleep, with read and write as from the dialog before.
    else if (hub) hub.grantFolder(threadId ?? hub.front() ?? "", message.path, "write");
    else target?.addFolder(message.path);
  } catch (err) {
    target?.notice("error", err instanceof Error ? err.message : String(err));
  }
});
const serve = (onPort: number) =>
  startWebServer({
    port: onPort,
    blobs,
    kbRoot,
    ...(hub ? { hub } : {}),
    ...(agent ? { agent } : {}),
    ...(reader ? { reader } : {}),
    dev: values.dev,
    clientDir: join(repoRoot, "dist", "client"),
    prefsFile: join(stateDir(), "ui-prefs.json"),
    // Where the default model is kept. The recording changes nothing on disk.
    ...(values.demo ? {} : { settingsDir: dirname(permissionsFile) }),
    ...(chooseFolder ? { chooseFolder } : {}),
  });
const portWasChosen = values.port !== undefined || process.env["PORT"] !== undefined;

let web: RunningWebServer;
try {
  web = await serve(port).catch((err: NodeJS.ErrnoException) => {
    // The default port is taken, most likely by Pi Desk running for another
    // project. Each instance has its own cookie, so a second one can simply
    // take any free port (0 asks the system for one).
    if (err.code === "EADDRINUSE" && !portWasChosen) return serve(0);
    throw err;
  });
} catch (err) {
  const code = (err as NodeJS.ErrnoException).code;
  fail(code === "EADDRINUSE" ? `Port ${port} is already in use. Try --port <other>.` : `Could not start the server: ${(err as Error).message}`);
}

stopWeb = () => web.close();
stopReader = () => reader?.stop() ?? Promise.resolve();

if (hasParent()) {
  // Started by the Mac app: hand it the link directly. The link carries the
  // access token, so it is not printed — the app writes our output to a log file.
  console.log(`Pi Desk server is running for ${projectDir} on port ${web.port}.`);
  tellParent({ type: "ready", url: web.url, projectDir });
} else {
  console.log(`\n  Pi Desk is running.\n  Project: ${projectDir}\n  Open:    ${web.url}\n`);
}
if (values.demo) console.log("  Demo mode: replaying a recording. No model is called and no tool runs.\n");
if (values.open && !openInBrowser(web.url)) console.log("  Could not open a browser here. Open the link above yourself.\n");

if (agent) {
  const only = agent;
  void only.start().then(() => {
    const status = only.getState().agent;
    if (status.phase === "crashed") console.error(`  Agent failed to start: ${status.detail}\n${status.stderrTail}`);
  });
}

function fail(message: string): never {
  console.error(message);
  try {
    rmSync(foldersDir, { recursive: true, force: true });
  } catch {
    // Called before that folder was made (a bad port, a folder that is not a project): there is nothing to remove.
  }
  tellParent({ type: "failed", message });
  process.exit(1);
}
