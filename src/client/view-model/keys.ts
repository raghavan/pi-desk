/**
 * Which of the window's own keys a key press may set off. Pure functions: the
 * window's handlers (`App.tsx`) read the facts off the event and the page, and
 * ask here.
 *
 * The window listens for keys wherever the focus is, so the same press is
 * often also meant for the control it was typed in. These rules keep one
 * press from doing two things: answering a permission question nobody was
 * looking at, or stopping Pi's run when Esc was pressed to close something.
 */

/**
 * Where the key was pressed.
 *  - `page`: nothing that takes text (the body, a button, the conversation).
 *  - `composer` / `empty-composer`: the message box, with or without something written in it.
 *  - `field`: any other place text is typed or chosen (a rename box, the intent editor, a filter, a select).
 *  - `code-editor`: the reader's editor, including its own find box.
 */
export type KeyPlace = "page" | "composer" | "empty-composer" | "field" | "code-editor";

export interface KeyFacts {
  /** Something nearer the focus already acted on this press (`event.defaultPrevented`). */
  handled: boolean;
  /** The key is being held down (`event.repeat`). */
  repeat: boolean;
  /** An input method is composing a character (`event.isComposing`): the press belongs to it. */
  composing: boolean;
  /** A dialog lies over the page. */
  dialogOpen: boolean;
  /** The conversation is the view on screen (not the library). */
  conversationShown: boolean;
  place: KeyPlace;
}

/** A press that is somebody else's: already used, a held key, or part of composing a character. */
const spent = (facts: KeyFacts): boolean => facts.handled || facts.repeat || facts.composing;

/**
 * May ⌘↵ / ⇧⌘↵ / ⌘D answer the open permission question?
 *
 * Only as a press of its own, with the question on screen and nothing over
 * it, and not from a place where the same keys mean something else. The
 * message box is the one exception, because that is where the focus rests:
 * while it is empty the keys answer the question, as the hints on the buttons
 * say. With a draft in it, ⌘↵ sends the draft and the question waits.
 */
export function mayAnswerQuestion(facts: KeyFacts): boolean {
  if (spent(facts) || facts.dialogOpen || !facts.conversationShown) return false;
  return facts.place === "page" || facts.place === "empty-composer";
}

/**
 * May Esc stop Pi's run?
 *
 * Not when Esc was for something else: a dialog, a menu or a box that closed
 * on it (they mark the press handled or keep it to themselves), a character
 * being composed, the editor's find box, another text field. And not from
 * the library, where the run is in a thread that is not on screen.
 */
export function mayStopRun(facts: KeyFacts): boolean {
  if (spent(facts) || facts.dialogOpen || !facts.conversationShown) return false;
  return facts.place === "page" || facts.place === "composer" || facts.place === "empty-composer";
}

/** May Shift+A archive the open thread? Only from the conversation, as a press of its own, outside any text and with no menu open. */
export function mayArchive(facts: KeyFacts & { menuOpen: boolean }): boolean {
  return !spent(facts) && !facts.dialogOpen && !facts.menuOpen && facts.conversationShown && facts.place === "page";
}
