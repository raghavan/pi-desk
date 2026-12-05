/**
 * State of the reader pane: which file it shows, and where you have been.
 *
 * This is view state for one window, like "is this card expanded", so it stays
 * in the browser and never goes to the server. Pure, like the other reducers.
 *
 * The reader shows one file at a time. There are no tabs; instead it keeps a
 * history, as a web browser does: opening something pushes where you were onto
 * `back`, and going back pushes onto `forward`.
 */

import type { Viewing } from "../../shared/viewing.ts";

export interface ReaderTarget {
  /** Absolute, or relative to the project folder; the server settles which. */
  path: string;
  line?: number;
  column?: number;
  /** Show the change a tool call proposes to this file (its `toolCallId`), as a diff, instead of the file. */
  proposal?: string;
}

export interface ReaderState {
  /** Is the pane on screen? Hiding it keeps the file and the history. */
  visible: boolean;
  current: ReaderTarget | null;
  back: ReaderTarget[];
  forward: ReaderTarget[];
  /** Goes up on every navigation, so the view re-reveals a target even if it equals the last one. */
  visit: number;
  /** What the cursor or selection is on, for attaching to a prompt. `null` when nothing is shown. */
  viewing: Viewing | null;
  /** Should the reader show each file Pi reads or changes? Off unless you turn it on. */
  follow: boolean;
}

export type ReaderAction =
  /** Show this place. Where you were goes onto the back stack. */
  | { type: "open"; target: ReaderTarget }
  | { type: "back" }
  | { type: "forward" }
  /** The cursor moved within the current file: remember it, so "back" returns to the exact spot. */
  | { type: "moved"; line: number; column: number }
  /** The server said what the path really is (absolute, normalized). */
  | { type: "resolved"; path: string }
  | { type: "viewing"; viewing: Viewing | null }
  | { type: "toggle_follow" }
  | { type: "hide" }
  | { type: "toggle" };

export const MAX_HISTORY = 100;

export const initialReaderState: ReaderState = { visible: false, current: null, back: [], forward: [], visit: 0, viewing: null, follow: false };

export function readerReducer(state: ReaderState, action: ReaderAction): ReaderState {
  switch (action.type) {
    case "open": {
      const here = state.current;
      // Re-opening the very same place is a re-reveal, not a new history entry.
      const same =
        here !== null && here.path === action.target.path && here.line === action.target.line && here.column === action.target.column && here.proposal === action.target.proposal;
      return {
        ...state,
        // A different file (or a diff): what was being viewed no longer is, until the view reports again.
        viewing: here !== null && here.path === action.target.path && action.target.proposal === undefined ? state.viewing : null,
        visible: true,
        current: action.target,
        back: here === null || same ? state.back : [...state.back, here].slice(-MAX_HISTORY),
        forward: same ? state.forward : [],
        visit: state.visit + 1,
      };
    }
    case "back": {
      const target = state.back.at(-1);
      if (target === undefined || state.current === null) return state;
      return { ...state, viewing: null, visible: true, current: target, back: state.back.slice(0, -1), forward: [...state.forward, state.current], visit: state.visit + 1 };
    }
    case "forward": {
      const target = state.forward.at(-1);
      if (target === undefined || state.current === null) return state;
      return { ...state, viewing: null, visible: true, current: target, forward: state.forward.slice(0, -1), back: [...state.back, state.current], visit: state.visit + 1 };
    }
    case "moved":
      if (state.current === null || (state.current.line === action.line && state.current.column === action.column)) return state;
      return { ...state, current: { ...state.current, line: action.line, column: action.column } };
    case "resolved":
      return state.current === null || state.current.path === action.path ? state : { ...state, current: { ...state.current, path: action.path } };
    case "viewing":
      return { ...state, viewing: action.viewing };
    case "toggle_follow":
      return { ...state, follow: !state.follow };
    case "hide":
      return state.visible ? { ...state, visible: false } : state;
    case "toggle":
      // Nothing to show yet: there is no pane to bring back.
      return state.current === null ? state : { ...state, visible: !state.visible };
  }
}
