import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ThreadInfo } from "../src/shared/hub.ts";
import { parseClientMsg } from "../src/shared/protocol.ts";
import type { Connection } from "../src/client/net/connection.ts";
import { Composer } from "../src/client/view/Composer.tsx";
import { ReviewBar } from "../src/client/view/ReviewBar.tsx";

const finishedAt = "2026-12-13T21:25:00.000Z";
const thread = { id: "t1", title: "Fix the badge", review: { finishedAt, queuedAt: finishedAt } } as unknown as ThreadInfo;
const connection = { call: vi.fn(async () => undefined) } as unknown as Connection;

describe("the review bar", () => {
  afterEach(() => vi.useRealTimers());

  it("says how long ago Pi completed, and has one button: Reviewed, without a place in the queue or Later", () => {
    vi.useFakeTimers({ now: Date.parse(finishedAt) + 12 * 60_000 });
    const html = renderToStaticMarkup(createElement(ReviewBar, { thread, connection }));
    expect(html).toContain(">Completed 12 min ago</span>");
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html).toContain(">Reviewed</button>");
    expect(html).not.toMatch(/Review \d+ of|Later|next|Pi finished/);
  });

  it("sits on top of the message box, which then loses its top corners", () => {
    const bar = createElement(ReviewBar, { thread, connection });
    const props = { canSend: true, canQueue: false, queue: [], queuePaused: false, onUnqueue: () => undefined, onResumeQueue: () => undefined, busy: false, stopping: false, onSend: () => undefined, onStop: () => undefined, viewing: null, attached: false, onToggleAttached: () => undefined };
    const html = renderToStaticMarkup(createElement(Composer, { ...props, review: bar }));
    expect(html).toMatch(/<div class="review-bar"[^]*?<\/div><div class="box under-review">/);
    expect(renderToStaticMarkup(createElement(Composer, props))).toContain('<div class="box">');
  });

  it("no longer takes Later: the server refuses review_later", () => {
    expect(parseClientMsg('{"kind":"review_later","reqId":"c1","threadId":"t1"}')).toBeNull();
    expect(parseClientMsg('{"kind":"mark_reviewed","reqId":"c1","threadId":"t1"}')).toEqual({ kind: "mark_reviewed", reqId: "c1", threadId: "t1" });
  });
});
