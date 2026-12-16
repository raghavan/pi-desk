import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Connection } from "../src/client/net/connection.ts";
import { setPref } from "../src/client/net/prefs.ts";
import { ArtifactDock } from "../src/client/view/ArtifactDock.tsx";
import { keepVideoPlace, keptDockWidth, videoPlace } from "../src/client/view-model/video-place.ts";
import type { ThreadInfo } from "../src/shared/hub.ts";

describe("a video in the artifacts panel: where you stopped it", () => {
  it("comes back to the place you left it, after the panel is drawn anew", () => {
    const places = new Map<string, number>();
    keepVideoPlace(places, "/kb/a.mp4?v=1", 42.5, 90, false);
    expect(videoPlace(places, "/kb/a.mp4?v=1", 90)).toBe(42.5);
  });

  it("starts from the beginning when the video was written again, watched to the end, or barely begun", () => {
    const places = new Map<string, number>();
    keepVideoPlace(places, "/kb/a.mp4?v=1", 42.5, 90, false);
    expect(videoPlace(places, "/kb/a.mp4?v=2", 90)).toBeUndefined();
    keepVideoPlace(places, "/kb/a.mp4?v=1", 90, 90, true);
    expect(videoPlace(places, "/kb/a.mp4?v=1", 90)).toBeUndefined();
    keepVideoPlace(places, "/kb/b.mp4?v=1", 0.2, 90, false);
    expect(places.has("/kb/b.mp4?v=1")).toBe(false);
  });

  it("ignores a place past the end of a shorter video", () => {
    expect(videoPlace(new Map([["v", 80]]), "v", 60)).toBeUndefined();
  });
});

describe("the artifacts panel's width: the same in every thread", () => {
  it("reads a kept width, and the default for none or nonsense", () => {
    expect(keptDockWidth("620", 280)).toBe(620);
    expect(keptDockWidth(null, 280)).toBeUndefined();
    expect(keptDockWidth("abc", 280)).toBeUndefined();
    expect(keptDockWidth("100", 280)).toBeUndefined();
  });

  it("opens another thread's panel at the width you dragged it to", () => {
    const thread = { id: "t2", title: "a", intent: { text: "x", checkedAt: new Date().toISOString() } } as unknown as ThreadInfo;
    const kept = new Map<string, string>();
    const had = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => kept.set(k, v), removeItem: (k: string) => kept.delete(k) } });
    setPref("pi-desk.artifacts-width", "620");
    try {
      const html = renderToStaticMarkup(createElement(ArtifactDock, { thread, connection: {} as Connection, signal: "", toggleSignal: 0, turn: 0, onStatus: () => undefined, startOpen: true }));
      expect(html).toContain("width:620px");
    } finally {
      if (had) Object.defineProperty(globalThis, "localStorage", had);
      else delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });
});
