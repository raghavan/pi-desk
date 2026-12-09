import type { UiState } from "../state/ui-reducer.ts";
import { isPending } from "../state/ui-reducer.ts";

/** Problems the user should know about, shown above the conversation. */
export function Banners({ ui, onRestart, onDismissError }: { ui: UiState; onRestart: () => void; onDismissError: () => void }) {
  const agent = ui.app?.agent;
  const restarting = isPending(ui, "restart_agent");
  return (
    <>
      {ui.conn === "closed" && (
        <div className="banner banner-bad" role="alert">
          {/* Worded to be true in the Mac app too, where there is no terminal to look at. */}
          <strong>Disconnected from the Pi Desk server.</strong> Retrying… If you started the server from a terminal and restarted it, open the new link
          it printed there.
        </div>
      )}
      {agent?.phase === "crashed" && (
        <div className="banner banner-bad" role="alert">
          <div className="banner-row">
            <span>
              <strong>The agent process stopped unexpectedly.</strong> {agent.detail}.{" "}
              {ui.app?.session?.sessionFile
                ? "Your conversation is saved; restarting resumes it."
                : "This conversation was not being saved, so restarting begins a new one."}
            </span>
            <button className="btn" onClick={onRestart} disabled={restarting || ui.conn !== "open"}>
              {restarting ? "Restarting…" : "Restart agent"}
            </button>
          </div>
          {agent.stderrTail.trim() !== "" && (
            <details>
              <summary>Error output</summary>
              <pre>{agent.stderrTail}</pre>
            </details>
          )}
        </div>
      )}
      {ui.error !== null && (
        <div className="banner banner-warn" role="alert">
          <div className="banner-row">
            <span>{ui.error}</span>
            <button className="btn btn-quiet" onClick={onDismissError}>
              Dismiss
            </button>
          </div>
        </div>
      )}
      {ui.app && ui.app.diagnostics.malformed > 0 && (
        <div className="banner banner-warn">
          <details>
            <summary>
              {ui.app.diagnostics.malformed} unreadable message{ui.app.diagnostics.malformed === 1 ? "" : "s"} from Pi were skipped
            </summary>
            <pre>
              {ui.app.diagnostics.last?.reason}
              {ui.app.diagnostics.last?.sample ? `\n${ui.app.diagnostics.last.sample}` : ""}
            </pre>
          </details>
        </div>
      )}
    </>
  );
}
