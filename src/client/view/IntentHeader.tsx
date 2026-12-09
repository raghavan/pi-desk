import { useEffect, useRef, useState } from "react";
import type { ThreadInfo } from "../../shared/hub.ts";
import { MAX_DONE_WHEN_CHARS, MAX_INTENT_CHARS, MAX_INTENT_WORDS, countWords } from "../../shared/intent.ts";
import type { IntentAction, ThreadIntent } from "../../shared/intent.ts";
import type { Connection } from "../net/connection.ts";

export interface IntentHeaderProps {
  thread: ThreadInfo;
  connection: Connection;
  /** Your messages in the thread so far. */
  turn: number;
  /** Artifacts saved in the thread. */
  artifacts: number;
}

/**
 * The top of the artifacts panel: what this conversation is for (`shared/intent.ts`).
 *
 * Most of the time it is a headline with a "done when" line under it. It asks
 * for you only when Pi changed its own intent (Keep new / Undo / Split), when
 * Pi thinks the work moved away from yours (a suggestion under your words), or
 * when Pi could not tell what you want (a question with answers to pick). A
 * suggestion you passed over by sending another message folds into a small
 * "drifting" mark on the chip; click the chip to see it again.
 *
 * Click the headline to write the intent yourself. From then on it is yours:
 * Pi can point out drift but never rewrites it.
 */
export function IntentHeader({ thread, connection, turn, artifacts }: IntentHeaderProps) {
  const intent = thread.intent;
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unfolded, setUnfolded] = useState(false);
  // Another thread, another panel.
  useEffect(() => {
    setEditing(false);
    setError(null);
    setUnfolded(false);
  }, [thread.id]);

  /** Sends the action and says whether it was done. A refusal is shown under the panel. */
  const act = (action: IntentAction): Promise<boolean> => {
    setBusy(true);
    setError(null);
    return connection
      .call({ kind: "intent_action", threadId: thread.id, intent: action })
      .then(
        () => true,
        (err: unknown) => {
          setError(err instanceof Error ? err.message : String(err));
          return false;
        },
      )
      .finally(() => setBusy(false));
  };

  if (editing) {
    return (
      <IntentEditor
        intent={intent}
        busy={busy}
        error={error}
        onCancel={() => {
          setEditing(false);
          setError(null);
        }}
        // The editor closes only once the intent is saved: after a refusal it stays, with what you wrote and the reason.
        onSave={(text, doneWhen) => void act({ action: "edit", text, ...(doneWhen !== "" ? { doneWhen } : {}) }).then((saved) => saved && setEditing(false))}
      />
    );
  }

  const hasText = intent !== undefined && intent.text !== "";
  const changed = intent?.changed;
  const suggestion = intent?.suggestion;
  // A suggestion you passed over (you sent another message) folds away until you ask for it.
  const folded = suggestion !== undefined && turn > suggestion.turn && !unfolded;
  const sinceCheck = intent === undefined ? null : Math.max(0, turn - intent.checkedTurn);

  return (
    <section className="intent" aria-label="Intent of this thread">
      {hasText ? (
        <>
          <Chip intent={intent} turn={turn} folded={folded} onUnfold={() => setUnfolded(true)} />
          <button type="button" className="intent-title" title="Click to write it yourself" onClick={() => setEditing(true)}>
            {intent.text}
          </button>
          {changed !== undefined ? (
            <p className="intent-was">{changed.from}</p>
          ) : (
            intent.doneWhen !== undefined && <p className="intent-sub">Done when: {intent.doneWhen}</p>
          )}
          {changed !== undefined && (
            <>
              {changed.reason !== undefined && <p className="intent-sub intent-reason">Why: {changed.reason}</p>}
              <div className="intent-actions">
                <button type="button" className="intent-pill primary" disabled={busy} onClick={() => void act({ action: "keep" })}>
                  Keep new
                </button>
                <button type="button" className="intent-pill" disabled={busy} onClick={() => void act({ action: "undo" })}>
                  Undo
                </button>
                <button type="button" className="intent-pill" disabled={busy} title="Branch this thread for the new goal; this one goes back to its intent" onClick={() => void act({ action: "split" })}>
                  Split into new thread
                </button>
              </div>
            </>
          )}
        </>
      ) : (
        <div className="intent-empty">
          <p className="intent-sub">Pi sets the intent of this thread once it knows what you want.</p>
          <button type="button" className="intent-pill" onClick={() => setEditing(true)}>
            Write it yourself
          </button>
        </div>
      )}

      {suggestion !== undefined && !folded && (
        <div className="intent-card" role="group" aria-label="Pi's suggestion">
          <span className="intent-card-label">Your recent work looks like</span>
          <p className="intent-card-text">{suggestion.text}</p>
          {suggestion.reason !== undefined && <p className="intent-sub">Why: {suggestion.reason}</p>}
          <div className="intent-actions">
            <button type="button" className="intent-pill primary" disabled={busy} onClick={() => void act({ action: "accept" })}>
              Use Pi's wording
            </button>
            <button type="button" className="intent-pill" disabled={busy} title="This detour is on purpose: Pi will not suggest it again until the work moves" onClick={() => void act({ action: "keep-mine" })}>
              Keep mine
            </button>
            <button type="button" className="intent-pill" disabled={busy} title="Branch this thread for the detour; your intent here stays" onClick={() => void act({ action: "split" })}>
              Split into new thread
            </button>
          </div>
        </div>
      )}

      {intent?.question !== undefined && (
        <div className="intent-card" role="group" aria-label="Pi needs a call">
          <span className="intent-card-label">Pi needs a call</span>
          <p className="intent-card-text">{intent.question.text}</p>
          <div className="intent-actions">
            {intent.question.options.map((option, i) => (
              <button key={option} type="button" className={`intent-pill${i === 0 ? " primary" : ""}`} disabled={busy} onClick={() => void act({ action: "answer", answer: option })}>
                {option}
              </button>
            ))}
            <button
              type="button"
              className="intent-pill"
              disabled={busy}
              onClick={() =>
                void act({ action: "dismiss-question" }).then((done) => {
                  if (done) document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message to Pi"]')?.focus();
                })
              }
            >
              Answer in chat…
            </button>
          </div>
        </div>
      )}

      {hasText && (
        <dl className="intent-stats">
          <div>
            <dd>{turn}</dd>
            <dt>{turn === 1 ? "message" : "messages"}</dt>
          </div>
          <div>
            <dd>{artifacts}</dd>
            <dt>{artifacts === 1 ? "artifact" : "artifacts"}</dt>
          </div>
          <div>
            <dd>{sinceCheck}</dd>
            <dt>since checked</dt>
          </div>
        </dl>
      )}
      {error !== null && (
        <p className="intent-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

function Chip({ intent, turn, folded, onUnfold }: { intent: ThreadIntent; turn: number; folded: boolean; onUnfold: () => void }) {
  if (intent.changed !== undefined) {
    return (
      <span className="intent-chip warn">
        <span aria-hidden="true">⇄</span> Changed at message {intent.changed.turn}
      </span>
    );
  }
  const who = intent.by === "you" ? "yours" : intent.refinedTurn !== undefined && intent.refinedTurn >= turn ? "updated by Pi" : "set by Pi";
  if (folded) {
    return (
      <button type="button" className="intent-chip drifting" title="Pi thinks the work has moved away from this. Show its suggestion" onClick={onUnfold}>
        <span className="intent-dot" aria-hidden="true" /> Intent · {who} · drifting
      </button>
    );
  }
  return (
    <span className="intent-chip">
      <span className="intent-dot" aria-hidden="true" /> Intent · {who}
    </span>
  );
}

function IntentEditor({ intent, busy, error, onSave, onCancel }: { intent: ThreadIntent | undefined; busy: boolean; error: string | null; onSave: (text: string, doneWhen: string) => void; onCancel: () => void }) {
  const [text, setText] = useState(intent?.text ?? "");
  const [doneWhen, setDoneWhen] = useState(intent?.doneWhen ?? "");
  const first = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    first.current?.focus();
    first.current?.select();
  }, []);
  const words = countWords(text);
  const tooLong = words > MAX_INTENT_WORDS;
  const save = () => {
    if (busy || text.trim() === "" || tooLong) return;
    onSave(text.trim(), doneWhen.trim());
  };
  const keys = (event: React.KeyboardEvent) => {
    // Keys pressed while an input method composes a character (e.g. for Japanese) belong to it.
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      // Esc leaves the editor; it must not also stop Pi's run.
      event.preventDefault();
      event.stopPropagation();
      onCancel();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      save();
    }
  };
  return (
    <section className="intent editing" aria-label="Write the intent of this thread">
      <label className="intent-field">
        <span>
          What this thread is for ({words}/{MAX_INTENT_WORDS} words)
        </span>
        <textarea ref={first} rows={2} maxLength={MAX_INTENT_CHARS} value={text} onChange={(event) => setText(event.target.value)} onKeyDown={keys} />
      </label>
      <label className="intent-field">
        <span>Done when (optional)</span>
        <input type="text" maxLength={MAX_DONE_WHEN_CHARS} value={doneWhen} onChange={(event) => setDoneWhen(event.target.value)} onKeyDown={keys} />
      </label>
      <p className="intent-sub">Once you write it, it is yours: Pi can point out drift but never rewrites it.</p>
      <div className="intent-actions">
        <button type="button" className="intent-pill primary" disabled={busy || text.trim() === "" || tooLong} onClick={save}>
          Save
        </button>
        <button type="button" className="intent-pill" onClick={onCancel}>
          Cancel
        </button>
      </div>
      {error !== null && (
        <p className="intent-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
