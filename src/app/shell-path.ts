/**
 * The command search path (PATH) your shell would give a command.
 *
 * An app opened from the Dock or Finder gets the Mac's bare default PATH
 * (/usr/bin:/bin:/usr/sbin:/sbin), not the one your shell sets up. Commands Pi
 * runs would then not find Homebrew's tools, nvm's Node, and the like. So the
 * app asks your login shell once, at launch, what PATH it sets, and uses that.
 * (Started by the `pi-desk` command, the app already has the terminal's PATH.)
 */
import { spawnSync } from "node:child_process";
import type { SpawnSyncReturns } from "node:child_process";

const MARK = "__PI_DESK_PATH__";

export type RunShell = (shell: string, args: string[]) => Pick<SpawnSyncReturns<string>, "stdout" | "status">;

const runShell: RunShell = (shell, args) =>
  // `-i -l`: an interactive login shell reads the same files a Terminal window does (.zprofile, .zshrc, …).
  // A shell set-up that waits for input is cut off by the timeout; the app then keeps the PATH it has.
  spawnSync(shell, args, { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined } });

/** The login shell's PATH, or null if it could not be read. The markers keep out anything the shell's start-up files print. */
export function loginShellPath(shell: string = process.env["SHELL"] || "/bin/zsh", run: RunShell = runShell): string | null {
  const result = run(shell, ["-i", "-l", "-c", `printf '%s%s%s' ${MARK} "$PATH" ${MARK}`]);
  const match = new RegExp(`${MARK}(.*?)${MARK}`, "s").exec(result.stdout ?? "");
  const path = match?.[1]?.trim();
  return path ? path : null;
}

/** The shell's entries first, then any of the app's own that the shell does not have; no duplicates. */
export function mergePaths(fromShell: string, current: string | undefined): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of [...fromShell.split(":"), ...(current ?? "").split(":")]) {
    if (entry === "" || seen.has(entry)) continue;
    seen.add(entry);
    out.push(entry);
  }
  return out.join(":");
}
