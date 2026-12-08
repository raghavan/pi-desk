/**
 * The page's small view settings, kept by the server (see `server/ui-prefs.ts`
 * for why not in the browser's storage). Loaded once before the page is first
 * drawn, so a component can read a setting synchronously as it starts.
 *
 * Without the server's answer (an old server, a test page) the browser's own
 * storage is used, as before.
 */
let prefs: Record<string, string> | null = null;

/** Fetch the settings. Never fails: without them, the defaults. */
export async function loadPrefs(): Promise<void> {
  try {
    const response = await fetch("/prefs", { credentials: "same-origin" });
    if (!response.ok) return;
    const value: unknown = await response.json();
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      prefs = Object.fromEntries(Object.entries(value as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
    }
  } catch {
    // Not loaded: the browser's storage, or the defaults.
  }
}

export function getPref(key: string): string | null {
  if (prefs !== null) return prefs[key] ?? null;
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** Keep a setting (null forgets it). Saved in the background; a failure only means it is not remembered. */
export function setPref(key: string, value: string | null): void {
  if (prefs !== null) {
    if (value === null) delete prefs[key];
    else prefs[key] = value;
    void fetch("/prefs", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key, value }) }).catch(() => undefined);
    return;
  }
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // not remembered, then
  }
}
