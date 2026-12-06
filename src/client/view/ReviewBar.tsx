import { useState } from "react";
import { reviewQueue } from "../../shared/hub.ts";
import type { HubState, ThreadInfo } from "../../shared/hub.ts";
import type { Connection } from "../net/connection.ts";

/** "9:12 AM" today, "Dec 4, 9:12 AM" on another day. */
export function finishedLabel(iso: string, now: Date = new Date()): string {
  const when = new Date(iso);
  if (Number.isNaN(when.getTime())) return "";
  const time = when.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return when.toDateString() === now.toDateString() ? time : `${when.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${time}`;
}

/**
 * Above a thread that waits for review: its place in the queue, and the two
 * ways out of it. "Reviewed, next" takes it out and opens the next one;
 * "Later" sends it to the back of the queue.
 */
export function ReviewBar({ hub, thread, connection, onOpenThread }: { hub: HubState; thread: ThreadInfo; connection: Connection; onOpenThread: (threadId: string) => void }) {
  const [busy, setBusy] = useState(false);
  const review = thread.review;
  if (!review) return null;
  const queue = reviewQueue(hub.threads);
  const place = queue.findIndex((t) => t.id === thread.id) + 1;
  const next = queue.find((t) => t.id !== thread.id);
  const act = (kind: "mark_reviewed" | "review_later") => {
    setBusy(true);
    void connection
      .call({ kind, threadId: thread.id })
      .then(() => {
        if (next) onOpenThread(next.id);
      })
      .catch((err: unknown) => window.alert(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
  };
  return (
    <div className="review-bar" role="region" aria-label="Review">
      <span>
        <strong>
          Review {place} of {queue.length}
        </strong>{" "}
        · Pi finished at {finishedLabel(review.finishedAt)}
      </span>
      <span className="review-bar-actions">
        {queue.length > 1 && (
          <button type="button" className="btn btn-quiet" disabled={busy} title="Send it to the back of the queue" onClick={() => act("review_later")}>
            Later
          </button>
        )}
        <button type="button" className="btn btn-send" disabled={busy} title={next ? `Then open "${next.title}"` : "That was the last one"} onClick={() => act("mark_reviewed")}>
          {next ? "Reviewed, next" : "Reviewed"}
        </button>
      </span>
    </div>
  );
}
