import { useEffect, useState } from "react";
import type { ThreadInfo } from "../../shared/hub.ts";
import type { Connection } from "../net/connection.ts";
import { relativeTime } from "../view-model/header.ts";

/**
 * On top of the message box of a thread that waits for review: when Pi finished, and "Reviewed", which takes the
 * thread out of the queue and nothing more. You stay on the thread; the review chip in the sidebar opens the next one.
 */
export function ReviewBar({ thread, connection }: { thread: ThreadInfo; connection: Connection }) {
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now);
  // "12 min ago" has to keep counting while the thread is open.
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(tick);
  }, []);
  const review = thread.review;
  if (!review) return null;
  const reviewed = () => {
    setBusy(true);
    void connection
      .call({ kind: "mark_reviewed", threadId: thread.id })
      .catch((err: unknown) => window.alert(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
  };
  return (
    <div className="review-bar" role="region" aria-label="Review">
      <span title={new Date(review.finishedAt).toLocaleString()}>Completed {relativeTime(review.finishedAt, now)}</span>
      <button type="button" className="btn btn-send btn-review" disabled={busy} title="Take it out of the review queue" onClick={reviewed}>
        Reviewed
      </button>
    </div>
  );
}
