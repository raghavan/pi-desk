/**
 * Small decisions made once at startup, kept apart from `main.ts` so they can
 * be tested: is this folder a sensible project, and how to open a browser.
 */
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { sep } from "node:path";

/**
 * The agent may read anything inside the project folder without asking. That
 * is fine for a project and wrong for your home folder, which holds SSH keys,
 * the Pi login file and every other project. So a folder that *contains* your
 * home folder (the home folder itself, `/Users`, `/`) is refused as a project.
 *
 * Returns the reason to refuse, or `null` when the folder is acceptable.
 */
export function projectFolderProblem(projectDir: string, home: string): string | null {
  const project = real(projectDir);
  const homeReal = real(home);
  const contains = homeReal === project || homeReal.startsWith(project.endsWith(sep) ? project : project + sep);
  if (!contains) return null;
  const what = project === homeReal ? "your home folder" : "a folder that contains your home folder";
  return `${projectDir} is ${what}. The agent can read everything in its project folder without asking, so start Pi Desk inside one project instead (cd into it, or pass --project <dir>).`;
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** The command that opens a URL in the default browser, or `null` where we do not know one. */
export function browserCommand(platform: NodeJS.Platform, url: string): { command: string; args: string[] } | null {
  switch (platform) {
    case "darwin":
      return { command: "open", args: [url] };
    case "win32":
      // `start` is a cmd builtin; the empty string is the window title it expects first.
      return { command: "cmd", args: ["/c", "start", "", url] };
    case "linux":
      return { command: "xdg-open", args: [url] };
    default:
      return null;
  }
}

/** Open `url` in the default browser. Best effort: returns false when it could not even be tried. */
export function openInBrowser(url: string, platform: NodeJS.Platform = process.platform): boolean {
  const launch = browserCommand(platform, url);
  if (!launch) return false;
  try {
    // No shell: the URL is passed as one argument and never interpreted.
    const child = spawn(launch.command, launch.args, { stdio: "ignore", detached: true });
    child.on("error", () => {}); // e.g. the opener is not installed; the link is printed anyway
    child.unref();
    return true;
  } catch {
    return false;
  }
}
