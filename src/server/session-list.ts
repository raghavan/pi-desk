/**
 * Lists the sessions Pi has stored for a project folder.
 *
 * Pi's RPC protocol can switch to a session but has no command to list them,
 * so this uses the one piece of Pi's SDK the plan allowed for: the read-only
 * `SessionManager.list`. The sessions stay where Pi keeps them; nothing is
 * copied or indexed here.
 *
 * The SDK is loaded on first use (about half a second, once) so that starting
 * the server does not pay for it.
 */

import { realpathSync } from "node:fs";

export interface StoredSession {
  path: string;
  id: string;
  name?: string;
  modified: Date;
  messageCount: number;
  firstMessage: string;
}

export async function listStoredSessions(projectDir: string): Promise<StoredSession[]> {
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  // Pi files a session under the folder it was started in, as the system reports it (symlinks
  // resolved: on a Mac, /tmp is really /private/tmp). Ask for the same spelling or nothing matches.
  let cwd = projectDir;
  try {
    cwd = realpathSync(projectDir);
  } catch {
    // The folder is gone: let Pi answer for the path as given.
  }
  // The same override Pi itself honours, so tests (and you) can point both at another folder.
  const sessions = await SessionManager.list(cwd, process.env["PI_CODING_AGENT_SESSION_DIR"] || undefined);
  return sessions.map((s) => ({ path: s.path, id: s.id, modified: s.modified, messageCount: s.messageCount, firstMessage: s.firstMessage, ...(s.name !== undefined ? { name: s.name } : {}) }));
}
