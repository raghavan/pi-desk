/**
 * How the outcome panel words its figures. Unknown is always said as
 * "unknown", never as 0: a run whose cost Pi did not report is not a free run.
 */
import type { receiptTotals } from "../../shared/outcomes.ts";

export function formatCost(cost: number | null): string {
  if (cost === null) return "unknown";
  return cost === 0 ? "$0" : cost < 0.01 ? `$${cost.toFixed(4)}` : `$${cost.toFixed(2)}`;
}

export function formatElapsed(ms: number | null): string {
  if (ms === null) return "unknown";
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m ${seconds % 60}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function formatReceiptTokens(tokens: number | null): string {
  if (tokens === null) return "unknown";
  return tokens >= 1000 ? `${(tokens / 1000).toFixed(tokens >= 10_000 ? 0 : 1)}k tok` : `${tokens} tok`;
}

/**
 * The thread's estimated cost per accepted run: everything the finished runs cost, accepted or not, divided by the
 * runs you accepted. Said plainly when it cannot be known: nothing accepted yet, or a run whose cost is unknown.
 */
export function costPerAccepted(totals: ReturnType<typeof receiptTotals>): string {
  if (totals.accepted === 0) return totals.runs === 0 ? "no runs yet" : "nothing accepted yet";
  const per = formatCost(totals.knownCost / totals.accepted);
  return totals.unknownCost > 0 ? `at least ${per} (${totals.unknownCost} ${totals.unknownCost === 1 ? "run's" : "runs'"} cost unknown)` : `${per} (list-price estimate)`;
}
