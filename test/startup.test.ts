import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { createServer } from "node:net";
import type { Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { browserCommand, projectFolderProblem } from "../src/server/startup.ts";

let base: string;
beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "pi-desk-startup-")));
  for (const dir of ["home/code/app", "home-backup/app", "elsewhere/app"]) mkdirSync(join(base, dir), { recursive: true });
  symlinkSync(join(base, "home"), join(base, "link-to-home"));
});

describe("projectFolderProblem", () => {
  const home = () => join(base, "home");

  it("accepts a project inside the home folder, or somewhere else entirely", () => {
    expect(projectFolderProblem(join(base, "home/code/app"), home())).toBeNull();
    expect(projectFolderProblem(join(base, "home/code"), home())).toBeNull();
    expect(projectFolderProblem(join(base, "elsewhere/app"), home())).toBeNull();
  });

  it("refuses the home folder itself: the agent could read your keys and every project without asking", () => {
    expect(projectFolderProblem(home(), home())).toContain("is your home folder");
  });

  it("refuses any folder that contains the home folder, up to the root", () => {
    expect(projectFolderProblem(base, home())).toContain("contains your home folder");
    expect(projectFolderProblem("/", home())).toContain("contains your home folder");
  });

  it("is not confused by a folder whose name merely starts like the home folder's", () => {
    expect(projectFolderProblem(join(base, "home-backup/app"), home())).toBeNull();
    expect(projectFolderProblem(join(base, "home-backup"), home())).toBeNull();
  });

  it("sees through a symlink to the home folder", () => {
    expect(projectFolderProblem(join(base, "link-to-home"), home())).toContain("is your home folder");
  });
});

describe("browserCommand", () => {
  const url = "http://127.0.0.1:4317/?t=abc&x=1";
  it("passes the link as a single argument to the platform's opener", () => {
    expect(browserCommand("darwin", url)).toEqual({ command: "open", args: [url] });
    expect(browserCommand("linux", url)).toEqual({ command: "xdg-open", args: [url] });
    expect(browserCommand("win32", url)).toEqual({ command: "cmd", args: ["/c", "start", "", url] });
  });
  it("gives up politely on a platform it does not know", () => {
    expect(browserCommand("aix", url)).toBeNull();
  });
});

describe("the pi-desk command", () => {
  const launcher = fileURLToPath(new URL("../bin/pi-desk.js", import.meta.url));
  const children: ChildProcess[] = [];
  const servers: Server[] = [];
  afterEach(async () => {
    for (const child of children.splice(0)) child.kill("SIGTERM");
    await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  });

  /** Run the launcher in `cwd` with `home` as the home folder; resolve with its output once it has started or exited. */
  function run(cwd: string, home: string, args: string[]): Promise<{ output: string; exit: number | null }> {
    // --browser: the server form (without it, the command opens the Mac app, and a test must not
    // open windows). --demo: no Pi and no model. --no-open: no browser tab either.
    const child = spawn(process.execPath, [launcher, "--browser", "--demo", "--no-open", ...args], { cwd, env: { ...process.env, HOME: home, PORT: undefined } });
    children.push(child);
    return new Promise((done) => {
      let output = "";
      const onData = (chunk: Buffer) => {
        output += chunk.toString();
        if (output.includes("Demo mode")) done({ output, exit: null });
      };
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      child.on("exit", (code) => done({ output, exit: code }));
    });
  }

  it("serves the folder it is started in, from any folder", async () => {
    const project = join(base, "home/code/app");
    const { output, exit } = await run(project, join(base, "home"), ["--port", "0"]);
    expect(exit).toBeNull(); // still running
    expect(output).toContain("Pi Desk is running.");
    expect(output).toContain(`Project: ${project}`);
    expect(output).toMatch(/Open: {4}http:\/\/127\.0\.0\.1:\d+\/\?t=\S+/);
  }, 20_000);

  it("refuses to start in the home folder", async () => {
    const { output, exit } = await run(join(base, "home"), join(base, "home"), ["--port", "0"]);
    expect(exit).toBe(1);
    expect(output).toContain("is your home folder");
    expect(output).not.toContain("Pi Desk is running.");
  }, 20_000);

  it("in its app form, checks the folder in the terminal before any window opens", async () => {
    // No --browser here. Every case stops before the app is started (`--dry-run` where it would be).
    const appForm = (cwd: string, args: string[]) =>
      new Promise<{ output: string; exit: number | null }>((done) => {
        const child = spawn(process.execPath, [launcher, ...args], { cwd, env: { ...process.env, HOME: join(base, "home") } });
        children.push(child);
        let output = "";
        child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
        child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
        child.on("exit", (code) => done({ output, exit: code }));
      });
    // Run from the home folder with no folder named: a conversation without a folder, not an error.
    const atHome = await appForm(join(base, "home"), ["--dry-run"]);
    expect(atHome).toMatchObject({ exit: 0, output: expect.stringContaining("Would open Pi Desk without a folder.") });
    const inProject = await appForm(join(base, "home/code/app"), ["--dry-run"]);
    expect(inProject).toMatchObject({ exit: 0, output: expect.stringContaining(`Would open Pi Desk for ${join(base, "home/code/app")}`) });
    // Naming the home folder as the project is still refused.
    const homeNamed = await appForm(join(base, "home/code/app"), ["--project", join(base, "home")]);
    expect(homeNamed).toMatchObject({ exit: 1, output: expect.stringContaining("is your home folder") });
    const missing = await appForm(join(base, "home/code/app"), ["--project", join(base, "no-such-folder")]);
    expect(missing).toMatchObject({ exit: 1, output: expect.stringContaining("project folder not found") });
    expect(atHome.output + inProject.output + homeNamed.output + missing.output).not.toContain("Opened Pi Desk");
  }, 20_000);

  it("takes a free port when the usual one is busy, so two projects can run side by side", async () => {
    // Make sure 4317 is taken: by us, or already by something else on this machine.
    const blocker = createServer();
    await new Promise<void>((done) => {
      blocker.once("error", () => done()).listen(4317, "127.0.0.1", () => {
        servers.push(blocker);
        done();
      });
    });
    const { output, exit } = await run(join(base, "home/code/app"), join(base, "home"), []);
    expect(exit).toBeNull();
    const port = Number(/127\.0\.0\.1:(\d+)/.exec(output)?.[1]);
    expect(port).toBeGreaterThan(0);
    expect(port).not.toBe(4317);
  }, 20_000);

  it("still reports a busy port when you chose the port yourself", async () => {
    const blocker = createServer();
    const taken = await new Promise<number>((done) => blocker.listen(0, "127.0.0.1", () => done((blocker.address() as { port: number }).port)));
    servers.push(blocker);
    const { output, exit } = await run(join(base, "home/code/app"), join(base, "home"), ["--port", String(taken)]);
    expect(exit).toBe(1);
    expect(output).toContain(`Port ${taken} is already in use`);
  }, 20_000);
});
