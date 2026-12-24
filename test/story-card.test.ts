import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Connection } from "../src/client/net/connection.ts";
import { posterSrc, storyPhase } from "../src/client/view-model/story.ts";
import { GoalRow, StoryCard } from "../src/client/view/StoryCard.tsx";
import type { StoryVideo } from "../src/client/view/StoryCard.tsx";
import type { ThreadInfo } from "../src/shared/hub.ts";
import type { ThreadIntent } from "../src/shared/intent.ts";

const connection = {} as Connection;
const intent = (more: Partial<ThreadIntent> = {}): ThreadIntent => ({ text: "Illustrate every new book", title: "Daily pictures", by: "pi", setTurn: 1, checkedTurn: 1, ...more });
const thread = (more: Partial<ThreadInfo> = {}): ThreadInfo => ({ id: "t1", workspaceId: "w1", title: "Daily pictures", created: "2026-12-22T00:00:00Z", lastActive: "2026-12-22T00:00:00Z", folders: [], memory: { project: "p" }, activity: "idle", ...more });
const card = (t: ThreadInfo, video?: StoryVideo) => renderToStaticMarkup(createElement(StoryCard, { thread: t, connection, video }));
const row = (t: ThreadInfo) => renderToStaticMarkup(createElement(GoalRow, { thread: t, connection }));
const video: StoryVideo = { src: "/kb/a.mp4?v=1", title: "How it works", detail: "saved 4 min ago" };
const changed = { from: "Put the pictures in", fromTitle: "Book pictures", reason: "The work moved.", turn: 3 };
const suggestion = { text: "Pick a model per message", title: "Model router", turn: 3 };

describe("the story card", () => {
  it("shows the whole sentence, whose it is and when it is done", () => {
    const html = card(thread({ intent: intent({ doneWhen: "The job runs" }) }));
    expect(html).toContain("Illustrate every new book");
    expect(html).toContain("Set by Pi");
    expect(html).toContain("Done when: The job runs");
    expect(html).not.toContain("<video");
    expect(card(thread({ intent: intent({ by: "you" }) }))).toContain("Yours");
  });

  it("offers to write it yourself while there is none, with no video under it", () => {
    expect(card(thread())).toContain("Write it yourself");
  });

  it("offers Keep new, Undo and Split when Pi changed the goal, also after you sent another message", () => {
    for (const asks of [{ intentAsks: true as const }, {}]) {
      const html = card(thread({ intent: intent({ changed }), ...asks }));
      for (const text of ["Goal changed", "Put the pictures in", "The work moved.", "Keep new", "Undo", "Split into new thread"]) expect(html).toContain(text);
    }
  });

  it("puts a suggestion under your words, and folds it once you carried on", () => {
    const yours = intent({ by: "you", suggestion });
    const open = card(thread({ intent: yours, intentAsks: true }));
    for (const text of ["Illustrate every new book", "Pick a model per message", "Use Pi&#x27;s wording", "Keep mine", "Split into new thread"]) expect(open).toContain(text);
    const folded = card(thread({ intent: yours }));
    expect(folded).toContain("moved on");
    expect(folded).not.toContain("Keep mine");
  });

  it("draws each choice once when Pi asks a question while a change waits", () => {
    const html = card(thread({ intent: intent({ changed, question: { text: "Which one?", options: ["A", "B"], turn: 3 } }), intentAsks: true }));
    expect(html.match(/Keep new/g)).toHaveLength(1);
    expect(html.match(/Type my own/g)).toHaveLength(1);
  });

  it("sits above the video, which at rest is a picture from inside it with no player controls yet", () => {
    const html = card(thread({ intent: intent() }), video);
    expect(html.indexOf("Illustrate every new book")).toBeLessThan(html.indexOf("<video"));
    expect(html).not.toContain("story-rest");
    expect(html).toContain('aria-label="Play How it works"');
    expect(html).toContain('src="/kb/a.mp4?v=1#t=8"');
    expect(html).not.toContain("controls");
    expect(html).toContain("How it works · saved 4 min ago");
  });

  it("goes by what the video does: controls once started, a picture at rest and at the end", () => {
    expect(storyPhase({ paused: true, ended: false, currentTime: 0 })).toBe("rest");
    expect(storyPhase({ paused: false, ended: false, currentTime: 0 })).toBe("playing");
    expect(storyPhase({ paused: true, ended: false, currentTime: 30 })).toBe("paused");
    expect(storyPhase({ paused: true, ended: true, currentTime: 60 })).toBe("rest");
    expect(posterSrc("/kb/a.mp4?v=1")).toBe("/kb/a.mp4?v=1#t=8");
  });
});

describe("the row on the message box", () => {
  it("says the new goal in its short title, with the three choices", () => {
    const html = row(thread({ intent: intent({ changed }), intentAsks: true }));
    for (const text of ["Goal changed:", "Daily pictures", "Keep new", "Undo", ">Split<"]) expect(html).toContain(text);
    expect(row(thread({ intent: intent({ by: "you", suggestion }), intentAsks: true }))).toContain("Model router");
  });

  it("asks Pi's question with its answers", () => {
    const html = row(thread({ intent: intent({ question: { text: "Which README?", options: ["Schism"], turn: 1 } }), intentAsks: true }));
    for (const text of ["Pi asks:", "Which README?", "Schism", "Type my own"]) expect(html).toContain(text);
  });

  it("is gone when nothing is asked, or your next message put it away", () => {
    expect(row(thread({ intent: intent() }))).toBe("");
    expect(row(thread({ intent: intent({ changed }) }))).toBe("");
  });
});
