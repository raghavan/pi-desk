import { Context } from "./Context.tsx";
import type { ContextProps } from "./Context.tsx";
import { formatTokens } from "../view-model/header.ts";
import "./context-dock.css";

/** A compact, optional view of the current thread's usage and working context. */
export function ContextDock({ onClose, ...props }: ContextProps & { onClose: () => void }) {
  const usage = props.app?.usage;
  return (
    <aside className="context-dock" aria-label="Thread context and token usage">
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
        <section className="card context-dock-usage" aria-label="Session token totals">
          <div className="card-head"><h2>Model usage</h2><span className="panel-sub">session totals</span></div>
          {usage ? <>
            {([ ["Input", usage.tokens.input], ["Output", usage.tokens.output], ["Cache read", usage.tokens.cacheRead], ["Cache write", usage.tokens.cacheWrite] ] as const).map(([label, count]) => (
              <div className="ctx-row" key={label}><span>{label}</span><span className="figure" title={count.toLocaleString()}>{formatTokens(count)}</span></div>
            ))}
            {usage.cost > 0 && <p className="card-note">List-price estimate: ${usage.cost.toFixed(3)}</p>}
            <p className="card-note">Cumulative model traffic, not current context size.</p>
          </> : <p className="card-note">Usage is not available yet.</p>}
        </section>
        <Context {...props} overlayDetails />
      </div>
    </aside>
  );
}
