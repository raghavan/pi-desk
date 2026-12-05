#!/usr/bin/env node
/**
 * The `pi-desk` command: open Pi Desk for the folder you are in.
 *
 *   cd ~/code/my-project
 *   pi-desk                 # opens the Mac app
 *   pi-desk --browser       # runs the server here and opens a browser tab instead
 *   pi-desk --help
 *
 * Installed with `npm link` from this repository, which puts a symlink to this
 * file on your PATH. It is plain JavaScript on purpose: it must run before
 * anything is built. Everything else is TypeScript that Node runs directly.
 *
 * It checks it can run (Node version, dependencies), builds what is missing or
 * stale (the browser UI, the app bundle), and then either starts the app and
 * returns, or hands over to the server's entry point (`--browser`).
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const fail = (message) => {
  console.error(`pi-desk: ${message}`);
  process.exit(1);
};

if (Number(process.versions.node.split(".")[0]) < 24) fail(`needs Node 24 or newer (this is ${process.version}).`);

// Node resolves the symlink on PATH to the real file, so this is the repository.
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
if (root.split(sep).includes("node_modules")) {
  // Node will not run TypeScript from inside node_modules, which is where a copying install puts it.
  fail('was installed by copying. Install it with "npm link" from the Pi Desk folder instead.');
}
if (!existsSync(join(root, "node_modules", "ws"))) fail(`dependencies are not installed. Run "npm install" in ${root}.`);

/** Newest modification time under `dir`. */
function newest(dir) {
  let latest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    latest = Math.max(latest, entry.isDirectory() ? newest(path) : statSync(path).mtimeMs);
  }
  return latest;
}

const built = join(root, "dist", "client", "index.html");
const sources = Math.max(newest(join(root, "src", "client")), newest(join(root, "src", "shared")));
if (!existsSync(built) || statSync(built).mtimeMs < sources) {
  console.log("  Building the Pi Desk UI…");
  // The Vite config is relative to the repository, so build from there, not from your project.
  const build = spawnSync(process.execPath, [join(root, "node_modules", "vite", "bin", "vite.js"), "build", "--logLevel", "warn"], {
    cwd: root,
    stdio: "inherit",
  });
  if (build.status !== 0) fail("could not build the UI (see above).");
}

const load = (relative) => import(pathToFileURL(join(root, relative)).href);
const asked = new Set(process.argv.slice(2));
const wantsHelp = asked.has("--help") || asked.has("-h");
const useBrowser = asked.has("--browser") || process.platform !== "darwin";

if (wantsHelp || useBrowser) {
  // The server's own entry point: it serves the folder and prints (and opens) the link.
  process.argv = process.argv.filter((arg) => arg !== "--browser");
  if (!["--open", "--no-open"].some((flag) => asked.has(flag)) && !wantsHelp) process.argv.push("--open");
  await load("src/server/main.ts");
} else {
  // The Mac app. Check the folder here first, so a mistake is answered in the terminal, not in a dialog.
  const flagValue = (flag) => {
    const index = process.argv.indexOf(flag);
    return index === -1 ? undefined : process.argv[index + 1];
  };
  const named = flagValue("--project");
  const project = resolve(named ?? process.cwd());
  if (!existsSync(project) || !statSync(project).isDirectory()) fail(`project folder not found: ${project}`);
  const { projectFolderProblem } = await load("src/server/startup.ts");
  const problem = projectFolderProblem(project, homedir());
  // A folder named with --project must be usable. Run from the home folder with
  // no folder named, the app opens a conversation without one instead: folders
  // can be added there at any time.
  if (problem && named !== undefined) fail(problem);
  const withoutFolder = problem !== null;
  // For the tests: say what would be opened and stop, so that no window appears.
  if (asked.has("--dry-run")) {
    console.log(withoutFolder ? "  Would open Pi Desk without a folder." : `  Would open Pi Desk for ${project}`);
    process.exit(0);
  }

  const { APP_PATH, appIsCurrent, buildMacApp } = await load("scripts/make-mac-app.ts");
  if (!appIsCurrent()) {
    console.log("  Building the Pi Desk app…");
    buildMacApp();
  }

  // Start the app as its own process and return, like `code .` does. Running
  // its binary directly (rather than through `open`) hands it this terminal's
  // environment, so commands Pi runs later find the same tools you have here.
  // `--node` tells the app which Node to run the server with: this one.
  const { ELECTRON_RUN_AS_NODE: _unused, ...env } = process.env;
  const app = spawn(join(APP_PATH, "Contents", "MacOS", "Electron"), [...(withoutFolder ? [] : ["--project", project]), "--node", process.execPath, ...(asked.has("--demo") ? ["--demo"] : []), ...(asked.has("--new") ? ["--new"] : [])], {
    cwd: project,
    env,
    detached: true,
    stdio: "ignore",
  });
  app.on("error", (err) => fail(`could not start the app: ${err.message}`));
  app.unref();
  console.log(withoutFolder ? "  Opened Pi Desk without a folder. Add one from the header (or File → Add Folder to Conversation) when you need it." : `  Opened Pi Desk for ${project}`);
}
