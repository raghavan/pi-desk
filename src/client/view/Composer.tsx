import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { IMAGE_MIME_TYPES, blobPath, formatBytes } from "../../shared/images.ts";
import type { ImageRef } from "../../shared/images.ts";
import { describeViewing } from "../../shared/viewing.ts";
import type { Viewing } from "../../shared/viewing.ts";
import { uploadImage } from "../net/upload.ts";
import { attachReducer, chooseUploads, isUploading, noAttachments, readyImages } from "../view-model/attachments.ts";

interface ComposerProps {
  canSend: boolean;
  busy: boolean;
  stopping: boolean;
  onSend: (text: string, images: ImageRef[]) => void;
  onStop: () => void;
  /** What the reader is showing, if it is open on a file. */
  viewing: Viewing | null;
  /** Will `viewing` go with the next prompt? */
  attached: boolean;
  onToggleAttached: () => void;
  /** Changes whenever something asks for the prompt box to take the keyboard ("ask Pi about this"). */
  focusSignal: number;
  /** Does the current model take images? `undefined` when Pi does not say. */
  imageInput?: boolean | undefined;
}

const carriesFiles = (event: DragEvent): boolean => event.dataTransfer?.types.includes("Files") ?? false;

export function Composer({ canSend, busy, stopping, onSend, onStop, viewing, attached, onToggleAttached, focusSignal, imageInput }: ComposerProps) {
  const [text, setText] = useState("");
  const [attachments, dispatch] = useReducer(attachReducer, noAttachments);
  const [dropping, setDropping] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const nextId = useRef(1);
  const count = useRef(0);
  count.current = attachments.items.length;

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

  /** Files from the picker, the clipboard or a drop all come through here. */
  const attach = useCallback((files: readonly File[]) => {
    if (files.length === 0) return;
    const { accepted, notice } = chooseUploads(files, count.current);
    count.current += accepted.length;
    dispatch({ type: "notice", text: notice });
    for (const file of accepted) {
      const id = nextId.current++;
      dispatch({ type: "started", id, name: file.name || "pasted image" });
      uploadImage(file).then(
        (image) => dispatch({ type: "uploaded", id, image }),
        (err: unknown) => dispatch({ type: "failed", id, error: err instanceof Error ? err.message : String(err) }),
      );
    }
    input.current?.focus();
  }, []);

  // A picture dropped anywhere on the window is attached. Without this the
  // browser would try to navigate to the dropped file.
  useEffect(() => {
    let depth = 0;
    const over = (event: DragEvent) => {
      if (carriesFiles(event)) event.preventDefault();
    };
    const enter = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      depth++;
      setDropping(true);
    };
    const leave = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDropping(false);
    };
    const drop = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      depth = 0;
      setDropping(false);
      attach([...(event.dataTransfer?.files ?? [])]);
    };
    window.addEventListener("dragover", over);
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragleave", leave);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragover", over);
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("drop", drop);
    };
  }, [attach]);

  const images = readyImages(attachments);
  const uploading = isUploading(attachments);
  const sendable = canSend && !uploading && (text.trim() !== "" || images.length > 0);

  const submit = () => {
    if (!sendable) return;
    onSend(text.trim(), images);
    setText("");
    dispatch({ type: "cleared" });
  };

  return (
    <footer className={`composer${dropping ? " dropping" : ""}`}>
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
        {attachments.items.length > 0 && (
          <ul className="attachments" aria-label="Images attached to your next message">
            {attachments.items.map((item) => (
              <li key={item.id} className={`attachment ${item.status}`} title={item.status === "failed" ? item.error : item.name}>
                {item.status === "ready" ? <img src={blobPath(item.image.ref)} alt={item.name} /> : <span className="attachment-state">{item.status === "uploading" ? "…" : "!"}</span>}
                <span className="attachment-name">
                  {item.status === "failed" ? item.error : item.name}
                  {item.status === "ready" && <span className="attachment-size">{formatBytes(item.image.bytes)}</span>}
                </span>
                <button type="button" className="attachment-remove" aria-label={`Remove ${item.name}`} onClick={() => dispatch({ type: "removed", id: item.id })}>
                  ×
                </button>
              </li>
            ))}
          </ul>
        )}
        {attachments.notice && (
          <p className="attach-note" role="status">
            {attachments.notice}
          </p>
        )}
        {imageInput === false && attachments.items.length > 0 && (
          <p className="attach-note" role="status">
            The current model is not listed as taking images. Choose another from the model menu in the header.
          </p>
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
            onPaste={(event) => {
              // A copied screenshot arrives as a file on the clipboard. Text pastes as usual.
              const files = [...event.clipboardData.files];
              if (files.length === 0) return;
              event.preventDefault();
              attach(files);
            }}
            onKeyDown={(event) => {
              // Enter sends; Shift+Enter makes a new line. Ignore Enter while an
              // input method (e.g. for Japanese) is composing a character.
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                submit();
              }
            }}
          />
          <input
            ref={picker}
            type="file"
            className="attach-input"
            accept={IMAGE_MIME_TYPES.join(",")}
            multiple
            hidden
            tabIndex={-1}
            aria-hidden="true"
            onChange={(event) => {
              attach([...(event.target.files ?? [])]);
              // Clear it, so choosing the same file again is still a change.
              event.target.value = "";
            }}
          />
          <button type="button" className="btn btn-quiet btn-attach" title="Attach images (PNG, JPEG, GIF, WebP)" aria-label="Attach images" onClick={() => picker.current?.click()}>
            <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
              <rect x="2.5" y="3.5" width="15" height="13" rx="2" fill="none" stroke="currentColor" strokeWidth="1.5" />
              <circle cx="7" cy="8" r="1.5" fill="currentColor" />
              <path d="M3.5 14.5l4-4 3 3 2.5-2.5 3.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
            </svg>
          </button>
          {busy ? (
            <button className="btn btn-stop" onClick={onStop} disabled={stopping}>
              {stopping ? "Stopping…" : "Stop"}
            </button>
          ) : (
            <button className="btn btn-send" onClick={submit} disabled={!sendable} title={uploading ? "Waiting for the images to finish uploading" : undefined}>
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
          <span>
            <kbd>⌘V</kbd> or drop: attach an image
          </span>
        </div>
      </div>
      {dropping && (
        <div className="drop-veil" aria-hidden="true">
          Drop images to attach them
        </div>
      )}
    </footer>
  );
}
