/**
 * Remembers which folders were added to which session, so that reopening a
 * conversation brings its folders back.
 *
 * One small JSON file on this machine, in Pi Desk's own settings folder. Pi's
 * session files are left exactly as Pi writes them.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** How many sessions' folders are kept; the oldest are forgotten first. */
const MAX_SESSIONS = 500;

/** Where Pi Desk keeps what it must remember between runs. `PI_DESK_STATE_DIR` overrides it (tests, checks). */
export function stateDir(): string {
  const chosen = process.env["PI_DESK_STATE_DIR"];
  if (chosen) return chosen;
  return process.platform === "darwin" ? join(homedir(), "Library", "Application Support", "Pi Desk") : join(homedir(), ".config", "pi-desk");
}

export class FolderStore {
  private readonly file: string;

  constructor(file: string = join(stateDir(), "session-folders.json")) {
    this.file = file;
  }

  load(sessionId: string): string[] {
    const folders = this.read().get(sessionId);
    return folders ? [...folders] : [];
  }

  save(sessionId: string, folders: readonly string[]): void {
    const all = this.read();
    all.delete(sessionId); // re-inserting moves the session to the "newest" end
    if (folders.length > 0) all.set(sessionId, [...folders]);
    while (all.size > MAX_SESSIONS) all.delete(all.keys().next().value as string);
    mkdirSync(dirname(this.file), { recursive: true });
    const next = `${this.file}.next`;
    writeFileSync(next, `${JSON.stringify(Object.fromEntries(all), null, 1)}\n`);
    renameSync(next, this.file);
  }

  /** A missing or damaged file is an empty store: forgetting folders is safe, they can be added again. */
  private read(): Map<string, string[]> {
    try {
      const data: unknown = JSON.parse(readFileSync(this.file, "utf8"));
      if (typeof data !== "object" || data === null || Array.isArray(data)) return new Map();
      return new Map(Object.entries(data).filter((entry): entry is [string, string[]] => Array.isArray(entry[1]) && entry[1].every((folder) => typeof folder === "string")));
    } catch {
      return new Map();
    }
  }
}
