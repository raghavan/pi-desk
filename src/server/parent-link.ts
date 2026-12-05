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
  | { type: "failed"; message: string };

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
  return v["type"] === "failed" && typeof v["message"] === "string";
}
