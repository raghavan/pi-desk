/**
 * Each thread's outcome record (`shared/outcomes.ts`), one JSON file per
 * thread in a folder beside `workspaces.json`.
 *
 * That folder is sealed: no file tool of Pi's may touch it and sandboxed
 * commands may not write there (see `permission-settings.ts`). So the record
 * can be changed by the server only, on the owner's word from the page, and
 * by the server's own bookkeeping of runs. Pi cannot verify its own work.
 *
 * Writes go beside the file and are renamed over it. A file that cannot be
 * read counts as empty and is moved aside before it is replaced.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { emptyOutcome, parseOutcomeRecord } from "../shared/outcomes.ts";
import type { OutcomeRecord } from "../shared/outcomes.ts";

const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export class OutcomeStore {
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  private file(threadId: string): string {
    if (!ID.test(threadId)) throw new Error("Not a thread id.");
    return join(this.dir, `${threadId}.json`);
  }

  read(threadId: string): OutcomeRecord {
    const file = this.file(threadId);
    if (!existsSync(file)) return emptyOutcome();
    try {
      return parseOutcomeRecord(JSON.parse(readFileSync(file, "utf8")));
    } catch {
      return emptyOutcome();
    }
  }

  /** Apply `change` to the stored record and save it. Returns what was saved. A change that throws saves nothing. */
  mutate(threadId: string, change: (record: OutcomeRecord) => void): OutcomeRecord {
    const file = this.file(threadId);
    let record = emptyOutcome();
    if (existsSync(file)) {
      try {
        record = parseOutcomeRecord(JSON.parse(readFileSync(file, "utf8")));
      } catch {
        try {
          renameSync(file, `${file}.unreadable-${Date.now()}`);
        } catch {
          // Overwritten below if it cannot be moved.
        }
      }
    }
    change(record);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const next = `${file}.next-${process.pid}`;
    writeFileSync(next, `${JSON.stringify(record, null, 1)}\n`, { mode: 0o600 });
    renameSync(next, file);
    return record;
  }
}
