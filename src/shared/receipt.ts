/**
 * The receipt of a thread's work: how far it got. Changed, checked, merged,
 * running. Every part is a fact the server read (a tool call that ran, git's
 * answer); no model is asked and nothing is stored (`server/receipt.ts`).
 */
export interface ReceiptFile {
  /** Absolute. */
  path: string;
  name: string;
}

export interface Receipt {
  /** Files Pi's `edit` and `write` changed in the thread. A file a command changed is not known of. */
  files: ReceiptFile[];
  /** How many more there are than `files` lists. */
  more?: number;
  /** The branch they are on. Absent outside a repository. */
  branch?: string;
  /** Null when no code changed: there is nothing to check. */
  check: ReceiptCheck | null;
  /** Null when git cannot say: outside a repository, or the checkout is gone. */
  merge: ReceiptMerge | null;
  /** The checkout to try the work in: checked, not merged yet, and its package.json has a `try` script. */
  tryIn?: string;
  /** Null for every project but Pi Desk's own folder: only there does Pi Desk know what runs. */
  running: boolean | null;
}

export type ReceiptCheck =
  /** No check ran after the last edit of code. */
  | { outcome: "none" }
  /** "unknown": it ran, and the record does not say how it went. `command` is what ran, `name` its short form. */
  | { outcome: "passed" | "failed" | "unknown"; name: string; command: string };

export interface ReceiptMerge {
  /** The branch checked out in the repository's main folder. */
  into: string;
  state: "merged" | "uncommitted" | "unmerged";
  /** Unmerged: how many commits `into` lacks. */
  commits?: number;
}
