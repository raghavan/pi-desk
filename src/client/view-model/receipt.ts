/** Wording of the receipt line: how far the work got, and the one thing left. Pure functions. */
import type { Receipt, ReceiptCheck } from "../../shared/receipt.ts";

/** done: got there. next: the thing left to do. bad: it failed. later: not reached. */
export type StepState = "done" | "next" | "bad" | "later";

export interface ReceiptLine {
  /** One per step that is known: changed, checked, merged, running. */
  steps: StepState[];
  /** What is so. */
  now: string;
  /** What is left. Empty when nothing is. */
  left: string;
  tone: "next" | "bad" | "done";
}

export function receiptLine(receipt: Receipt): ReceiptLine {
  const { check, merge, running } = receipt;
  const merged = merge?.state === "merged";
  const checked: StepState | null = check === null ? null : check.outcome === "passed" ? "done" : check.outcome === "failed" ? "bad" : "next";
  const open = checked !== null && checked !== "done";
  const steps: StepState[] = ["done"];
  if (checked !== null) steps.push(checked);
  // Only one step is the next one: the first that is not done.
  if (merge !== null) steps.push(merged ? "done" : open ? "later" : "next");
  if (running !== null) steps.push(running ? "done" : open ? "later" : "next");

  const files = receipt.files.length + (receipt.more ?? 0);
  const count = `${files} ${files === 1 ? "file" : "files"} changed.`;
  const place = merged ? `In ${merge.into}.` : null;
  if (check?.outcome === "failed") return { steps, now: place ?? "", left: `${check.name} failed`, tone: "bad" };
  if (check?.outcome === "none") return { steps, now: place ?? count, left: "No check since the last edit", tone: "next" };
  if (check?.outcome === "unknown") return { steps, now: `${check.name} ran.`, left: "Its result was not recorded", tone: "next" };
  const sofar = check?.outcome === "passed" ? `${check.name} passed.` : count;
  if (merge?.state === "uncommitted") return { steps, now: sofar, left: "Not committed yet", tone: "next" };
  if (merge?.state === "unmerged") return { steps, now: sofar, left: `Not in ${merge.into} yet`, tone: "next" };
  if (running === false) return { steps, now: place ?? sofar, left: "Restart to run it", tone: "next" };
  if (running === true) return { steps, now: `In ${merge!.into} and running`, left: "", tone: "done" };
  return { steps, now: place === null || check === null ? (place ?? sofar) : `${sofar} ${place}`, left: "", tone: "done" };
}

export function checkedText(check: ReceiptCheck): string {
  if (check.outcome === "none") return "no check since the last edit of code";
  return { passed: "passed", failed: "failed", unknown: "ran; the command hides how it went" }[check.outcome];
}

export function mergedText(receipt: Receipt): string {
  const { merge } = receipt;
  if (merge === null) return "";
  if (merge.state === "uncommitted") return "changes not committed";
  if (merge.state === "unmerged") return `${merge.commits} ${merge.commits === 1 ? "commit" : "commits"} not in ${merge.into}`;
  return `in ${merge.into}`;
}
