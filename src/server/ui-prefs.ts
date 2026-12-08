/**
 * Small settings of the page (the sidebar's width, whether the artifacts panel
 * was closed), kept in a file by the server rather than in the browser.
 *
 * Why not the browser's own storage: the Mac app's browser session lives in
 * memory and ends with the app, and the server's address (its port) changes
 * from launch to launch, which a browser treats as a different site. Either
 * way such a setting would be forgotten every time the app is quit, updated
 * or reinstalled. A file beside the rest of Pi Desk's state is not.
 *
 * Only short values under keys starting `pi-desk.` are kept, and only a few of
 * them: this is for view settings, not for anything that must stay private.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type UiPrefs = Record<string, string>;

const KEY = /^pi-desk\.[a-z0-9.-]{1,64}$/;
const MAX_VALUE = 200;
const MAX_KEYS = 50;

export const isPrefKey = (key: unknown): key is string => typeof key === "string" && KEY.test(key);

/** Read the settings. A missing or damaged file has none; entries that do not fit the rules are dropped. */
export function readUiPrefs(file: string): UiPrefs {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return {};
  }
  const prefs: UiPrefs = {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) return prefs;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>).slice(0, MAX_KEYS)) {
    if (isPrefKey(key) && typeof entry === "string" && entry.length <= MAX_VALUE) prefs[key] = entry;
  }
  return prefs;
}

/**
 * Apply one change sent by a page: `{ "key": "pi-desk.x", "value": "…" }`, or `"value": null` to forget it.
 * Returns the new settings, or an error message to send back.
 */
export function applyUiPref(prefs: UiPrefs, body: unknown): UiPrefs | string {
  if (typeof body !== "object" || body === null) return "Expected an object.";
  const { key, value } = body as { key?: unknown; value?: unknown };
  if (!isPrefKey(key)) return "Unknown setting.";
  const next = { ...prefs };
  if (value === null) delete next[key];
  else if (typeof value === "string" && value.length <= MAX_VALUE) next[key] = value;
  else return "The value must be a short text, or null.";
  if (Object.keys(next).length > MAX_KEYS) return "Too many settings.";
  return next;
}

export function writeUiPrefs(file: string, prefs: UiPrefs): void {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(prefs, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, file);
}
