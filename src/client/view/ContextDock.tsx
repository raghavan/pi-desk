import { Context } from "./Context.tsx";
import type { ContextProps } from "./Context.tsx";
import type { ModelPrices, SessionUsage } from "../../shared/state/app-state.ts";
import { formatDollars, shareOf, tokenSplit } from "../view-model/context.ts";
import { formatTokens } from "../view-model/header.ts";
import "./context-dock.css";

/** A compact, optional view of the current thread: what it cost, its tokens, and what Pi is working from. */
export function ContextDock({ onClose, ...props }: ContextProps & { onClose: () => void }) {
  const usage = props.app?.usage ?? null;
  return (
    <aside className="context-dock" aria-label="Thread cost, tokens and context">
      <div className="dock-bar">
        <div className="dock-heading">
          <h2>Dev Tools</h2>
        </div>
        <span className="spacer" />
        <button type="button" className="dock-button" onClick={onClose} aria-label="Hide the Dev Tools panel" title="Hide (⌘B)">
          ×
        </button>
      </div>
      <div className="context-dock-scroll">
        <Spend usage={usage} />
        <Tokens usage={usage} prices={props.app?.session?.model?.prices} />
        <Context {...props} />
      </div>
    </aside>
  );
}

/** What the thread has cost so far: one figure, and what kind of figure it is. */
function Spend({ usage }: { usage: SessionUsage | null }) {
  const priced = usage !== null && usage.cost > 0;
  return (
    <section className="card context-dock-card" aria-label="Spent on this thread">
      <div className="card-head"><h2>Spent on this thread</h2></div>
      <p className="dock-figure" title={priced ? `$${usage.cost.toFixed(4)}` : undefined}>{priced ? `about ${formatDollars(usage.cost)}` : "—"}</p>
      <p className="card-note">
        {usage === null || usage.tokens.total === 0
          ? "Nothing yet: Pi has not called a model in this thread."
          : priced
            ? "Every model call in this thread so far, at the model's list prices. An estimate, not a bill: on a subscription you are not charged this."
            : "Pi has no list price for this model (a subscription or a local model), so there is no figure to show."}
      </p>
    </section>
  );
}

const SENT_PARTS = [
  { key: "reused", label: "Reused from cache", tone: "accent", about: "Already sent in an earlier call and kept by the provider. Billed at a fraction of the normal price." },
  { key: "stored", label: "Saved to cache", tone: "warn", about: "New in this call and kept for the next ones. Billed a little above the normal price, once." },
  { key: "fresh", label: "Not cached", tone: "muted", about: "Sent at the normal price and not kept." },
] as const;

/** The thread's tokens as what went in and what came out, and how much of what went in the cache carried. */
function Tokens({ usage, prices }: { usage: SessionUsage | null; prices: ModelPrices | undefined }) {
  if (usage === null || usage.tokens.total === 0) return null;
  const split = tokenSplit(usage.tokens, prices);
  const count = (tokens: number) => <span className="figure" title={`${tokens.toLocaleString()} tokens`}>{formatTokens(tokens)}</span>;
  return (
    <section className="card context-dock-card" aria-label="Tokens in this thread">
      <div className="card-head"><h2>Tokens</h2><span className="panel-sub">all model calls so far</span></div>
      <div className="dock-line"><span>Sent to the model</span>{count(split.sent)}</div>
      {split.sent > 0 && (
        <>
          <div className="context-bar" role="img" aria-label={`Of what was sent: ${SENT_PARTS.map((part) => `${shareOf(split[part.key], split.sent)} ${part.label.toLowerCase()}`).join(", ")}`}>
            {SENT_PARTS.map((part) => split[part.key] > 0 && <div key={part.key} className={`context-part tone-${part.tone}`} style={{ flex: `${split[part.key]} 0 2px` }} />)}
          </div>
          {SENT_PARTS.map((part) => (
            <div className="dock-line dock-line-sub" key={part.key} title={part.about}>
              <span><span className={`swatch tone-${part.tone}`} aria-hidden="true" /> {part.label}</span>
              <span><span className="panel-sub">{shareOf(split[part.key], split.sent)}</span> {count(split[part.key])}</span>
            </div>
          ))}
        </>
      )}
      <div className="dock-line dock-line-gap"><span>Written by the model</span>{count(split.written)}</div>
      {split.saved !== null && (
        <p className="dock-saving">
          The cache saved about <strong>{formatDollars(split.saved)}</strong>
          {usage.cost > 0 && <span className="panel-sub"> · without it this thread would have cost about {formatDollars(usage.cost + split.saved)}</span>}
        </p>
      )}
      <p className="card-note">
        Each call sends the whole conversation again, so this adds up far past the context size below.
        {split.saved === null && split.reused > 0 ? ` ${shareOf(split.reused, split.sent)} of it came from the cache, at a fraction of the price.` : ""}
      </p>
    </section>
  );
}
