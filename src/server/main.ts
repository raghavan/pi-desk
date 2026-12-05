/**
 * Entry point: parse flags, start the agent host and the web server, and shut
 * both down cleanly on Ctrl+C.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { AgentHost } from "./agent-host.ts";
import { FolderStore } from "./folder-store.ts";
import { hasParent, onParentGone, onParentMessage, tellParent } from "./parent-link.ts";
import { buildDemoLaunch, buildPiLaunch } from "./pi-launch.ts";
import { ReaderService } from "./reader/reader-service.ts";
import { openInBrowser, projectFolderProblem } from "./startup.ts";
import { startWebServer } from "./web-server.ts";
import type { RunningWebServer } from "./web-server.ts";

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

const reader = new ReaderService(projectDir);

// The list of added folders, for the permission gate inside Pi. In a private folder of its own, removed on exit.
const foldersDir = mkdtempSync(join(tmpdir(), "pi-desk-folders-"));

const agent = new AgentHost({
  projectDir,
  noFolder: values["without-folder"],
  folderDialog: hasParent(),
  foldersFile: join(foldersDir, "folders.json"),
  ...(values.ephemeral || values.demo ? {} : { folderStore: new FolderStore() }),
  onFolders: (folders) => reader.setFolders(folders),
  launch: (resumeSessionFile) =>
    values.demo
      ? buildDemoLaunch()
      : // First start: reopen the project's last session unless asked not to. A restart of the agent resumes the session it had.
        buildPiLaunch({ ephemeral: values.ephemeral, continueLast: !values.new, ...(resumeSessionFile !== undefined ? { resumeSessionFile } : {}) }),
});

// Registered before anything is started or announced: a stop request that
// arrives a moment after "ready" must find its handler in place, or the
// process would be killed outright and skip the clean shutdown of Pi.
let shuttingDown = false;
let stopWeb: (() => Promise<void>) | null = null;
let stopReader: (() => Promise<void>) | null = null;
async function shutdown(): Promise<void> {
  if (shuttingDown) process.exit(1); // second Ctrl+C: leave immediately
  shuttingDown = true;
  await Promise.allSettled([agent.stop(), stopWeb?.(), stopReader?.()]);
  rmSync(foldersDir, { recursive: true, force: true });
  process.exit(0);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
onParentGone(() => void shutdown());

// Started by the app, "Add folder" is the app's dialog; the chosen folder comes back over the same link.
const chooseFolder = hasParent() ? () => tellParent({ type: "choose-folder" }) : undefined;
onParentMessage((message) => {
  try {
    agent.addFolder(message.path);
  } catch (err) {
    agent.notice("error", err instanceof Error ? err.message : String(err));
  }
});
const serve = (onPort: number) =>
  startWebServer({ port: onPort, agent, reader, dev: values.dev, clientDir: join(repoRoot, "dist", "client"), ...(chooseFolder ? { chooseFolder } : {}) });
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
stopReader = () => reader.stop();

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

void agent.start().then(() => {
  const status = agent.getState().agent;
  if (status.phase === "crashed") console.error(`  Agent failed to start: ${status.detail}\n${status.stderrTail}`);
});

function fail(message: string): never {
  console.error(message);
  tellParent({ type: "failed", message });
  process.exit(1);
}
