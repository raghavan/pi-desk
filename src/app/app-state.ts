/**
 * What the app remembers between launches, so that quitting it (or installing
 * a new version over it) puts you back where you were: which project the
 * window had open, and where the window was. Which thread was showing is the
 * server's to remember (`viewedAt` in `workspace-store.ts`).
 *
 * The logic is pure; reading and writing the file are two small functions, as in `recents.ts`.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface WindowPlace {
  x: number;
  y: number;
  width: number;
  height: number;
  maximized?: boolean;
}

export interface AppState {
  /** The project folder open when the app last quit; null for a conversation without a folder. */
  project?: string | null;
  window?: WindowPlace;
}

export interface Area {
  x: number;
  y: number;
  width: number;
  height: number;
}

const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** Read the state. A missing or damaged file is an empty state; a damaged part is dropped on its own. */
export function loadAppState(file: string): AppState {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return {};
  }
  if (typeof value !== "object" || value === null) return {};
  const record = value as Record<string, unknown>;
  const state: AppState = {};
  const project = record["project"];
  if (project === null || (typeof project === "string" && project.startsWith("/"))) state.project = project;
  const place = record["window"] as Record<string, unknown> | undefined;
  if (typeof place === "object" && place !== null && isNumber(place["x"]) && isNumber(place["y"]) && isNumber(place["width"]) && isNumber(place["height"])) {
    state.window = { x: place["x"], y: place["y"], width: place["width"], height: place["height"], ...(place["maximized"] === true ? { maximized: true } : {}) };
  }
  return state;
}

/** Write the state. Written to a temporary file first, so a crash cannot leave half a file. */
export function saveAppState(file: string, state: AppState): void {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(temporary, file);
}

/**
 * The saved window place, if it can still be used: big enough, and mostly on
 * one of the screens there are now (a screen that was unplugged must not leave
 * the window out of sight). Null means "let the app choose".
 */
export function usablePlace(place: WindowPlace | undefined, screens: readonly Area[], minimum: { width: number; height: number }): WindowPlace | null {
  if (place === undefined || place.width < minimum.width || place.height < minimum.height) return null;
  const visible = screens.some((screen) => {
    const width = Math.min(place.x + place.width, screen.x + screen.width) - Math.max(place.x, screen.x);
    const height = Math.min(place.y + place.height, screen.y + screen.height) - Math.max(place.y, screen.y);
    // At least the title bar's worth of the window must be on this screen, to drag it by.
    return width >= 100 && height >= 40;
  });
  return visible ? place : null;
}
