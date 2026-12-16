/**
 * Going to another thread and back returns to where you were reading, not to the end.
 * Before, the conversation always opened following the output, so it jumped to the end.
 */
import { describe, expect, it } from "vitest";
import { FOLLOW_THRESHOLD_PX, placeOf, scrollTarget } from "../src/client/view-model/reading-place.ts";
import type { ReadingPlaces } from "../src/client/view-model/reading-place.ts";

describe("reading place", () => {
  it("scrolled up to read: the place is kept and given back, not the end", () => {
    const left = placeOf({ scrollTop: 1200, scrollHeight: 9000, clientHeight: 800 });
    expect(left).toEqual({ top: 1200, following: false });
    // Back in the thread, which has grown meanwhile: still at the same text.
    expect(scrollTarget(left!, { scrollTop: 0, scrollHeight: 12000, clientHeight: 800 })).toBe(1200);
  });

  it("at the end: it keeps following, to the new end", () => {
    const left = placeOf({ scrollTop: 9000 - 800 - (FOLLOW_THRESHOLD_PX - 1), scrollHeight: 9000, clientHeight: 800 });
    expect(left?.following).toBe(true);
    expect(scrollTarget(left!, { scrollTop: 0, scrollHeight: 12000, clientHeight: 800 })).toBe(12000);
  });

  it("a hidden conversation says nothing: its scroll of 0 does not overwrite where you were", () => {
    expect(placeOf({ scrollTop: 0, scrollHeight: 0, clientHeight: 0 })).toBeNull();
  });

  it("each thread keeps its own place", () => {
    const places: ReadingPlaces = new Map();
    places.set("a", { top: 300, following: false });
    places.set("b", { top: 0, following: true });
    expect(places.get("a")).toEqual({ top: 300, following: false });
    expect(places.get("c")).toBeUndefined(); // never read: opens at the end
  });
});
