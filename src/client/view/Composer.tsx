import { useEffect, useRef, useState } from "react";
import { describeViewing } from "../../shared/viewing.ts";
import type { Viewing } from "../../shared/viewing.ts";

interface ComposerProps {
  canSend: boolean;
  busy: boolean;
  stopping: boolean;
  onSend: (text: string) => void;
  onStop: () => void;
  /** What the reader is showing, if it is open on a file. */
  viewing: Viewing | null;
  /** Will `viewing` go with the next prompt? */
  attached: boolean;
  onToggleAttached: () => void;
  /** Changes whenever something asks for the prompt box to take the keyboard ("ask Pi about this"). */
  focusSignal: number;
}

export function Composer({ canSend, busy, stopping, onSend, onStop, viewing, attached, onToggleAttached, focusSignal }: ComposerProps) {
  const [text, setText] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);

  // Grow the box with its content, up to the CSS max-height.
  useEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [text]);

  // Return focus to the box when a run ends, so you can keep typing.
  useEffect(() => {
    if (!busy) input.current?.focus();
  }, [busy]);

  useEffect(() => {
    if (focusSignal > 0) input.current?.focus();
  }, [focusSignal]);

  const submit = () => {
    const trimmed = text.trim();
    if (!canSend || trimmed === "") return;
    onSend(trimmed);
    setText("");
  };

  return (
    <footer className="composer">
      <div className="column">
        {viewing && (
          <button
            type="button"
            className={`viewing-chip${attached ? "" : " detached"}`}
            aria-pressed={attached}
            title={attached ? "This goes with your next message. Click to leave it out." : "Not attached. Click to send it with your next message."}
            onClick={onToggleAttached}
          >
            <span className="viewing-label">{attached ? "viewing" : "not attached"}</span>
            {describeViewing(viewing)}
          </button>
        )}
        <div className="box">
          <span className="gutter" aria-hidden="true">
            &gt;
          </span>
          <textarea
            ref={input}
            rows={1}
            value={text}
            autoFocus
            placeholder={busy ? "Pi is working — press Esc to stop" : viewing && attached ? "Ask about what you are viewing…" : "Ask Pi…"}
            aria-label="Message to Pi"
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              // Enter sends; Shift+Enter makes a new line. Ignore Enter while an
              // input method (e.g. for Japanese) is composing a character.
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                submit();
              }
            }}
          />
          {busy ? (
            <button className="btn btn-stop" onClick={onStop} disabled={stopping}>
              {stopping ? "Stopping…" : "Stop"}
            </button>
          ) : (
            <button className="btn btn-send" onClick={submit} disabled={!canSend || text.trim() === ""}>
              Send
            </button>
          )}
        </div>
        <div className="hints">
          <span>
            <kbd>Enter</kbd> send
          </span>
          <span>
            <kbd>Shift</kbd>+<kbd>Enter</kbd> new line
          </span>
          <span>
            <kbd>Esc</kbd> stop
          </span>
          <span>
            <kbd>⌘P</kbd> open file
          </span>
        </div>
      </div>
    </footer>
  );
}
