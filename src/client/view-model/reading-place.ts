/**
 * Where you are reading in a conversation, so that going to another thread and
 * back returns to the same place instead of to the end. Kept in memory for as
 * long as the window is open, like the artifact each thread has open: no pref,
 * no server message, no field on the thread.
 */

/** How close to the bottom (px) still counts as "following the output". */
export const FOLLOW_THRESHOLD_PX = 80;

export interface ReadingPlace {
  /** The scroller's `scrollTop`. A conversation only grows at the end, so this stays the same text. */
  top: number;
  /** At the end: new output keeps being shown. */
  following: boolean;
}

/** Each thread's place, by thread id. */
export type ReadingPlaces = Map<string, ReadingPlace>;

export interface ScrollBox {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

/** Where the reader is now; null while the conversation is hidden (it has no box, and its scroll reads 0). */
export function placeOf(box: ScrollBox): ReadingPlace | null {
  if (box.clientHeight === 0) return null;
  return { top: box.scrollTop, following: box.scrollHeight - box.scrollTop - box.clientHeight < FOLLOW_THRESHOLD_PX };
}

/** Where to put the scroller when the conversation is shown again: the end while following, else where you left. */
export function scrollTarget(place: ReadingPlace, box: ScrollBox): number {
  return place.following ? box.scrollHeight : place.top;
}
