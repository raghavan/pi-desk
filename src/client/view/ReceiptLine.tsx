import { useEffect, useState } from "react";
import type { ThreadInfo } from "../../shared/hub.ts";
import type { Answers } from "../../shared/queries.ts";
import type { Connection } from "../net/connection.ts";
import { relativeTime } from "../view-model/header.ts";
import { checkedText, mergedText, receiptLine } from "../view-model/receipt.ts";
import { FileLink } from "./FileLink.tsx";

type Answer = Answers["receipt"];

/**
 * The thread's receipt, asked for again when a run ends and when the window comes to the front: you may have
 * merged somewhere else meanwhile. None while Pi works: what it said would no longer be so.
 */
export function useReceipt(connection: Connection, ready: boolean, signal: string): Answer | null {
  const [answer, setAnswer] = useState<Answer | null>(null);
  useEffect(() => {
    if (!ready) {
      setAnswer(null);
      return;
    }
    let gone = false;
    const ask = () => void connection.query({ type: "receipt" }).then((next) => !gone && setAnswer(next), () => undefined); // without an answer there is no line
    ask();
    window.addEventListener("focus", ask);
    return () => {
      gone = true;
      window.removeEventListener("focus", ask);
    };
  }, [connection, ready, signal]);
  return answer;
}

/**
 * On top of the message box, once Pi has finished: how far the work got (changed, checked, merged, running) and
 * the one thing left. A click opens what it was read from. A thread that waits for review has "Reviewed" on it,
 * which takes the thread out of the queue and nothing more; with no work to report it says when Pi finished.
 */
export function ReceiptLine({ thread, connection, answer, startOpen = false }: { thread: ThreadInfo; connection: Connection; answer: Answer | null; startOpen?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [trying, setTrying] = useState(false);
  const [open, setOpen] = useState(startOpen);
  const [now, setNow] = useState(Date.now);
  // "12 min ago" has to keep counting while the thread is open.
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(tick);
  }, []);
  const { review } = thread;
  const receipt = answer?.receipt ?? null;
  if (!review && receipt === null) return null;
  const finishedAt = review?.finishedAt ?? answer?.finishedAt;
  const line = receipt && receiptLine(receipt);
  const reviewed = () => {
    setBusy(true);
    void connection
      .call({ kind: "mark_reviewed", threadId: thread.id })
      .catch((err: unknown) => window.alert(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
  };
  const tryWork = () => {
    setTrying(true);
    void connection
      .call({ kind: "try_work", threadId: thread.id })
      .catch(() => undefined) // the reason is in the banner
      .finally(() => setTrying(false));
  };
  const ago = finishedAt === undefined ? null : relativeTime(finishedAt, now);
  return (
    <div className="receipt" role="region" aria-label={receipt ? "Receipt" : "Review"}>
      {receipt && open && (
        <dl className="receipt-facts">
          <dt>Changed</dt>
          <dd>
            {receipt.files.map((file, index) => (
              <span key={file.path}>
                {index > 0 && ", "}
                <FileLink target={{ path: file.path }}>{file.name}</FileLink>
              </span>
            ))}
            {receipt.more !== undefined && ` and ${receipt.more} more`}
            {receipt.branch !== undefined && <span className="receipt-src"> · on {receipt.branch}</span>}
          </dd>
          {receipt.check && (
            <>
              <dt>Checked</dt>
              <dd>
                {checkedText(receipt.check)}
                {receipt.check.outcome !== "none" && <code className="receipt-src">{receipt.check.command}</code>}
              </dd>
            </>
          )}
          {receipt.merge && (
            <>
              <dt>Merged</dt>
              <dd>{mergedText(receipt)}</dd>
            </>
          )}
          {receipt.running !== null && (
            <>
              <dt>Running</dt>
              <dd>{receipt.running ? "Pi Desk was started after the merge" : "Pi Desk was started before the merge"}</dd>
            </>
          )}
        </dl>
      )}
      <div className="receipt-line">
        {line ? (
          <button type="button" className="receipt-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
            <span className="receipt-steps" aria-hidden="true">
              {line.steps.map((step, index) => (
                <i key={index} className={step} />
              ))}
            </span>
            <span className="receipt-text">
              {line.now} {line.left !== "" && <span className={line.tone}>{line.left}</span>}
            </span>
            {ago !== null && (
              <span className="receipt-ago" title={new Date(finishedAt!).toLocaleString()}>
                {ago}
              </span>
            )}
          </button>
        ) : (
          <span className="receipt-text receipt-plain" title={new Date(finishedAt!).toLocaleString()}>
            Completed {ago}
          </span>
        )}
        {receipt?.tryIn !== undefined && (
          <button type="button" className="btn btn-try" disabled={trying} title={`Run it from ${receipt.tryIn}, before it is merged`} onClick={tryWork}>
            {trying ? "Opening…" : "Try"}
          </button>
        )}
        {review && (
          <button type="button" className="btn btn-send btn-review" disabled={busy} title="Take it out of the review queue" onClick={reviewed}>
            Reviewed
          </button>
        )}
      </div>
    </div>
  );
}
