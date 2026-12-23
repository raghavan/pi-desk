/**
 * Try this checkout of Pi Desk beside the one you use: its own window, with nothing of yours in it.
 *
 *   npm run try      (the Try button on the receipt line runs this)
 *
 * Everything it keeps (threads, settings, sessions, knowledge base, the window's own data, logs) is in a
 * temporary folder, removed when the window closes. It opens on a small project made for it, so a prompt
 * sent there changes nothing in this checkout. Your Pi login and models are used: a prompt costs what it costs.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import electronBinary from "electron";

const root = realpathSync(join(dirname(fileURLToPath(import.meta.url)), ".."));

/** Why this checkout cannot run on the packages it has, or null. A worktree has the main checkout's, linked. */
export function packagesProblem(folder: string): string | null {
  const modules = join(folder, "node_modules");
  if (!existsSync(modules)) return "its packages are not installed: run npm install there";
  const owner = dirname(realpathSync(modules));
  const lock = (dir: string) => readFileSync(join(dir, "package-lock.json"), "utf8");
  if (owner !== realpathSync(folder) && lock(owner) !== lock(folder)) return "this branch changes the packages, and its worktree shares the main checkout's: replace the node_modules link there with an install of its own";
  return null;
}

/** The temporary folder: where the window keeps everything, and the project it opens on. */
export function prepare(name: string): { dir: string; project: string; env: Record<string, string> } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-desk-try-")));
  const project = join(dir, `try-${name}`);
  mkdirSync(project);
  writeFileSync(join(project, "package.json"), '{\n  "name": "shop",\n  "type": "module",\n  "scripts": { "test": "node --test" }\n}\n');
  writeFileSync(join(project, "price.js"), "/** What a cart costs. */\nexport function total(items) {\n  return items.reduce((sum, item) => sum + item.price * item.quantity, 0);\n}\n");
  writeFileSync(join(project, "price.test.js"), 'import assert from "node:assert";\nimport test from "node:test";\nimport { total } from "./price.js";\n\ntest("adds up a cart", () => {\n  assert.equal(total([{ price: 2, quantity: 3 }]), 6);\n});\n');
  const git = (...args: string[]) => spawnSync("git", ["-C", project, "-c", "user.name=Pi Desk", "-c", "user.email=try@localhost", "-c", "commit.gpgsign=false", ...args]);
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-q", "-m", "A project to try things on");
  return { dir, project, env: { PI_DESK_STATE_DIR: join(dir, "state"), PI_DESK_KB_DIR: join(dir, "knowledge"), PI_CODING_AGENT_SESSION_DIR: join(dir, "sessions") } };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const problem = packagesProblem(root);
  if (problem !== null) {
    console.error(problem);
    process.exit(1);
  }
  const { dir, project, env } = prepare(basename(root));
  const app = spawn(electronBinary as unknown as string, [join(root, "src", "app", "main.ts"), "--project", project, "--node", process.execPath], {
    cwd: project,
    env: { ...process.env, ...env, ELECTRON_RUN_AS_NODE: undefined },
    stdio: "inherit",
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => app.kill(signal));
  app.on("error", (err) => {
    console.error(err.message);
    process.exit(1);
  });
  app.on("exit", (code) => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    process.exit(code ?? 0);
  });
}
