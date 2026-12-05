/**
 * The link to a parent process, when there is one.
 *
 * The Mac app starts this server as a child process and needs two things from
 * it: the address to open once it is listening, and a clear reason if it could
 * not start. Node gives a child started with an IPC channel `process.send`;
 * started any other way (the `pi-desk --browser` command, `npm start`, tests)
 * there is no channel and every function here does nothing.
 *
 * Java analogy: the child half of a `ProcessBuilder` pair that talks over a
 * pipe, with these types as the message contract both halves compile against.
 */

/** What the server tells the app that started it. */
export type ToParent =
  /** Listening. `url` carries the one-time token; the app opens it and keeps it out of logs. */
  | { type: "ready"; url: string; projectDir: string }
  /** Could not start. `message` is safe to show to the user. */
  | { type: "failed"; message: string }
  /**
   * The user pressed "Add folder": show the folder dialog. The answer comes back as `FromParent`,
   * with the same `purpose`: what the folder is for ("thread:<id>", "workspace:<id>", "new-workspace").
   */
  | { type: "choose-folder"; purpose?: string };

/** What the app tells the server it started. */
export type FromParent =
  /** The folder the user chose in the app's own dialog, to be added to the conversation. */
  { type: "add-folder"; path: string; purpose?: string };

/** Listen for the app's messages. Anything that is not a well-formed `FromParent` is ignored. */
export function onParentMessage(handle: (message: FromParent) => void): void {
  if (typeof process.send !== "function") return;
  process.on("message", (value: unknown) => {
    if (typeof value !== "object" || value === null) return;
    const v = value as Record<string, unknown>;
    if (v["type"] === "add-folder" && typeof v["path"] === "string") {
      handle({ type: "add-folder", path: v["path"], ...(typeof v["purpose"] === "string" ? { purpose: v["purpose"] } : {}) });
    }
  });
}

export function hasParent(): boolean {
  return typeof process.send === "function";
}

export function tellParent(message: ToParent): void {
  if (typeof process.send === "function") process.send(message);
}

/**
 * Call `onGone` when the parent goes away for any reason, including a crash.
 * A server with no window is of no use and would keep an agent process alive.
 */
export function onParentGone(onGone: () => void): void {
  if (typeof process.send === "function") process.once("disconnect", onGone);
}

export function isToParent(value: unknown): value is ToParent {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  if (v["type"] === "ready") return typeof v["url"] === "string" && typeof v["projectDir"] === "string";
  if (v["type"] === "choose-folder") return v["purpose"] === undefined || typeof v["purpose"] === "string";
  return v["type"] === "failed" && typeof v["message"] === "string";
}
