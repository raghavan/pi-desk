import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ThreadInfo } from "../src/shared/hub.ts";
import { parseClientMsg } from "../src/shared/protocol.ts";
import type { Connection } from "../src/client/net/connection.ts";
import { keepDraft, noAttachments } from "../src/client/view-model/attachments.ts";
import type { Drafts } from "../src/client/view-model/attachments.ts";
import { Composer } from "../src/client/view/Composer.tsx";
import { ReceiptLine } from "../src/client/view/ReceiptLine.tsx";

const finishedAt = "2026-12-13T21:25:00.000Z";
const thread = { id: "t1", title: "Fix the badge", review: { finishedAt, queuedAt: finishedAt } } as unknown as ThreadInfo;
const connection = { call: vi.fn(async () => undefined) } as unknown as Connection;

describe("the receipt line of a thread that waits for review, with no work to report", () => {
  afterEach(() => vi.useRealTimers());

  it("says how long ago Pi completed, and has one button: Reviewed, without a place in the queue or Later", () => {
    vi.useFakeTimers({ now: Date.parse(finishedAt) + 12 * 60_000 });
    const html = renderToStaticMarkup(createElement(ReceiptLine, { thread, connection, answer: null }));
    expect(html).toContain("Completed 12 min ago</span>");
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html).toContain(">Reviewed</button>");
    expect(html).not.toMatch(/Review \d+ of|Later|next|Pi finished/);
  });

  it("sits on top of the message box, which then loses its top corners", () => {
    const bar = createElement(ReceiptLine, { thread, connection, answer: null });
    const props = { canSend: true, canQueue: false, queue: [], queuePaused: false, onUnqueue: () => undefined, onSendNow: () => undefined, onResumeQueue: () => undefined, busy: false, stopping: false, onSend: () => undefined, onStop: () => undefined, viewing: null, attached: false, onToggleAttached: () => undefined };
    const html = renderToStaticMarkup(createElement(Composer, { ...props, review: bar }));
    expect(html).toMatch(/<div class="receipt"[^]*?<\/div><div class="box under-review">/);
    expect(renderToStaticMarkup(createElement(Composer, props))).toContain('<div class="box">');
  });

  it("offers Send now on a waiting message only while Pi works, and says so once Pi has it", () => {
    const props = { canSend: true, canQueue: true, queuePaused: false, onUnqueue: () => undefined, onSendNow: () => undefined, onResumeQueue: () => undefined, stopping: false, onSend: () => undefined, onStop: () => undefined, viewing: null, attached: false, onToggleAttached: () => undefined };
    const draw = (busy: boolean, sent?: true) => renderToStaticMarkup(createElement(Composer, { ...props, busy, queue: [{ id: "q1", text: "wait", ...(sent ? { sent } : {}) }] }));
    expect(draw(true)).toContain(">Send now</button>");
    expect(draw(false)).not.toContain("Send now");
    expect(draw(true, true)).toContain("Pi reads it after this step");
    expect(draw(true, true)).not.toMatch(/Send now|Remove queued/);
  });

  it("no longer takes Later: the server refuses review_later", () => {
    expect(parseClientMsg('{"kind":"review_later","reqId":"c1","threadId":"t1"}')).toBeNull();
    expect(parseClientMsg('{"kind":"mark_reviewed","reqId":"c1","threadId":"t1"}')).toEqual({ kind: "mark_reviewed", reqId: "c1", threadId: "t1" });
  });
});

describe("a draft", () => {
  const image = { id: 4, name: "a.png", status: "ready", image: { ref: "r", mime: "image/png" } } as never;

  it("is kept per thread while something is written, and is gone when nothing is", () => {
    const drafts: Drafts = new Map();
    keepDraft(drafts, "t1", { text: " ", attachments: noAttachments });
    expect(drafts.has("t1")).toBe(false);
    keepDraft(drafts, "t1", { text: "half a", attachments: { items: [image, { id: 5, name: "b", status: "failed", error: "x" }], notice: "n" } });
    expect(drafts.get("t1")).toEqual({ text: "half a", attachments: { items: [image], notice: null } });
    keepDraft(drafts, "t1", { text: "", attachments: { items: [image], notice: null } });
    expect(drafts.has("t1")).toBe(true);
    keepDraft(drafts, "t1", { text: "", attachments: noAttachments });
    expect(drafts.size).toBe(0);
  });

  it("is in the box again when the thread is shown", () => {
    const props = { canSend: true, canQueue: false, queue: [], queuePaused: false, onUnqueue: () => undefined, onSendNow: () => undefined, onResumeQueue: () => undefined, busy: false, stopping: false, onSend: () => undefined, onStop: () => undefined, viewing: null, attached: false, onToggleAttached: () => undefined };
    const html = renderToStaticMarkup(createElement(Composer, { ...props, draft: { text: "half a thought", attachments: noAttachments } }));
    expect(html).toContain("half a thought</textarea>");
  });

  it("the page says which thread it left", () => {
    expect(parseClientMsg('{"kind":"drop_unused","reqId":"c1","threadId":"t1"}')).toEqual({ kind: "drop_unused", reqId: "c1", threadId: "t1" });
  });
});
