/**
 * Runs a program with no network access at all, enforced by macOS.
 *
 * The TypeScript language server is the one third-party program this app runs
 * that has no business on the network, and it has a feature that would use
 * it: "automatic type acquisition" downloads type packages from the npm
 * registry when it sees a JavaScript project without them. A setting turns
 * that off (see `code-intel.ts`), but a setting is a request. This is the
 * guarantee: the process, and anything it starts, is refused every network
 * operation by the kernel.
 *
 * `sandbox-exec` ships with macOS. Apple marks it deprecated in favour of the
 * App Sandbox for App Store apps, but it is what command-line tools use for
 * exactly this, and it is checked at start-up rather than assumed.
 *
 * Java analogy: a `SecurityManager` policy with no `SocketPermission`, except
 * that the operating system enforces it, so nothing inside the process can
 * switch it off.
 */
import { existsSync } from "node:fs";

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
/** Everything is allowed as usual, except every kind of network operation (outbound, inbound, even loopback). */
export const NO_NETWORK_PROFILE = "(version 1)(allow default)(deny network*)";

export interface Launch {
  command: string;
  args: string[];
  /** True when the operating system will refuse the process any network access. */
  networkBlocked: boolean;
}

export function withoutNetwork(command: string, args: readonly string[], platform: NodeJS.Platform = process.platform): Launch {
  if (platform === "darwin" && existsSync(SANDBOX_EXEC)) {
    return { command: SANDBOX_EXEC, args: ["-p", NO_NETWORK_PROFILE, command, ...args], networkBlocked: true };
  }
  // No equivalent that is present on every other system. The setting below still applies.
  return { command, args: [...args], networkBlocked: false };
}
