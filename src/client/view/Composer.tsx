import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type { ReactNode } from "react";
import { IMAGE_MIME_TYPES, blobPath, formatBytes } from "../../shared/images.ts";
import type { ImageRef } from "../../shared/images.ts";
import { MAX_QUEUED } from "../../shared/state/app-state.ts";
import type { QueuedMessage } from "../../shared/state/app-state.ts";
import { describeViewing, parseViewing } from "../../shared/viewing.ts";
import type { Viewing } from "../../shared/viewing.ts";
import { uploadImage } from "../net/upload.ts";
import { attachReducer, chooseUploads, isUploading, noAttachments, readyImages } from "../view-model/attachments.ts";
import type { Draft } from "../view-model/attachments.ts";

interface ComposerProps {
  canSend: boolean;
  /** Pi is working and the queue has room: what is sent now waits its turn. */
  canQueue: boolean;
  /** Messages waiting to be sent, oldest first. */
  queue: readonly QueuedMessage[];
  /** The queue waits for you (after Stop, or a failure) instead of going on by itself. */
  queuePaused: boolean;
  onUnqueue: (id: string) => void;
  /** Give a waiting message to Pi in the middle of its run. */
  onSendNow: (id: string) => void;
  onResumeQueue: () => void;
  busy: boolean;
  stopping: boolean;
  onSend: (text: string, images: ImageRef[]) => void;
  onStop: () => void;
  /** What the reader is showing, if it is open on a file. */
  viewing: Viewing | null;
  /** Will `viewing` go with the next prompt? */
  attached: boolean;
  onToggleAttached: () => void;
  /** Does the current model take images? `undefined` when Pi does not say. */
  imageInput?: boolean | undefined;
  /** The conversation's settings (folders, permissions, model), shown under the box. */
  settings?: ReactNode;
  /** What was left in the box when this thread was last shown, and where to keep it from now on. */
  draft?: Draft | undefined;
  onDraft?: ((draft: Draft) => void) | undefined;
  /** The receipt line (how far the work got, and "Reviewed"), attached to the top of the box. */
  review?: ReactNode;
}

const carriesFiles = (event: DragEvent): boolean => event.dataTransfer?.types.includes("Files") ?? false;

export function Composer({ canSend, canQueue, queue, queuePaused, onUnqueue, onSendNow, onResumeQueue, busy, stopping, onSend, onStop, viewing, attached, onToggleAttached, imageInput, settings, review, draft, onDraft }: ComposerProps) {
  const [text, setText] = useState(draft?.text ?? "");
  const [attachments, dispatch] = useReducer(attachReducer, draft?.attachments ?? noAttachments);
  useEffect(() => onDraft?.({ text, attachments }), [onDraft, text, attachments]);
  const [dropping, setDropping] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const nextId = useRef(Math.max(0, ...attachments.items.map((item) => item.id)) + 1);
  const count = useRef(0);
  count.current = attachments.items.length;

  // Grow the box with its content, up to the CSS max-height.
  useEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [text]);

  // Return focus to the box when a run ends, so you can keep typing. Only when the focus is nowhere:
  // not out of a rename box, the intent editor or a dialog you are in the middle of.
  useEffect(() => {
    if (busy) return;
    const active = document.activeElement;
    if ((active === null || active === document.body) && document.querySelector('[role="dialog"]') === null) input.current?.focus();
  }, [busy]);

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
  const written = text.trim() !== "" || images.length > 0;
  const sendable = (canSend || canQueue) && !uploading && written;
  const queueFull = busy && queue.length >= MAX_QUEUED;
  // A stopped queue is set going again by the next run that ends well, so while Pi works it is not waiting for you.
  const waiting = queuePaused && !busy;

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
        {queue.length > 0 && (
          <section className={`queue${waiting ? " paused" : ""}`} aria-label="Queued messages">
            <header className="queue-head">
              <span className="queue-label">
                queued {queue.length}/{MAX_QUEUED}
              </span>
              <span className="queue-state">{waiting ? "Paused after Pi stopped." : "Sent one at a time, when Pi finishes."}</span>
              {waiting && (
                <button type="button" className="btn btn-quiet queue-resume" disabled={!canSend} onClick={onResumeQueue}>
                  Send next
                </button>
              )}
            </header>
            <ol className="queue-list">
              {queue.map((message, index) => {
                const shown = parseViewing(message.text).message.replace(/\s+/g, " ").trim();
                const pictures = message.images?.length ?? 0;
                return (
                  <li key={message.id} className="queued" title={shown}>
                    <span className="queued-index" aria-hidden="true">
                      {index + 1}
                    </span>
                    <span className="queued-text">{shown || "(images only)"}</span>
                    {pictures > 0 && <span className="queued-images">{pictures === 1 ? "1 image" : `${pictures} images`}</span>}
                    {message.sent ? (
                      <span className="queued-sent">Pi reads it after this step</span>
                    ) : (
                      <>
                        {busy && (
                          <button type="button" className="queued-now" aria-label={`Send queued message ${index + 1} now`} disabled={stopping} title="Pi reads it as soon as the step it is on ends, and keeps working" onClick={() => onSendNow(message.id)}>
                            Send now
                          </button>
                        )}
                        <button type="button" className="attachment-remove" aria-label={`Remove queued message ${index + 1}`} onClick={() => onUnqueue(message.id)}>
                          ×
                        </button>
                      </>
                    )}
                  </li>
                );
              })}
            </ol>
          </section>
        )}
        {queueFull && written && (
          <p className="attach-note" role="status">
            {MAX_QUEUED} messages are waiting, which is the most a conversation holds. Remove one, or wait until Pi has taken the next.
          </p>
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
            The current model is not listed as taking images. Choose another from the model menu under the message box.
          </p>
        )}
        {review}
        <div className={review ? "box under-review" : "box"}>
          <span className="gutter" aria-hidden="true">
            &gt;
          </span>
          <textarea
            ref={input}
            rows={1}
            value={text}
            autoFocus
            placeholder={busy ? (queueFull ? "Pi is working — the queue is full" : "Pi is working — Enter or Shift+Enter queues, Esc stops") : viewing && attached ? "Ask about what you are viewing…" : "Ask Pi…"}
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
              // Enter sends; Shift+Enter makes a new line. While Pi works, both
              // queue the message, and Option+Enter makes the new line instead.
              // Ignore Enter while an input method (e.g. for Japanese) is composing a character.
              if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
              // ⌘↵ with nothing written is not a message: it is left for the window, where it answers an open
              // permission question. With a draft it sends the draft, and the window leaves the question alone.
              if ((event.metaKey || event.ctrlKey) && !written) return;
              if (event.altKey) {
                event.preventDefault();
                const el = event.currentTarget;
                el.setRangeText("\n", el.selectionStart, el.selectionEnd, "end");
                setText(el.value);
              } else if (!event.shiftKey || busy) {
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
            <>
              {written && (
                <button className="btn btn-quiet btn-queue" onClick={submit} disabled={!sendable} title={queueFull ? `${MAX_QUEUED} messages are already waiting` : "Send this when Pi has finished"}>
                  Queue
                </button>
              )}
              <button className="btn btn-stop" onClick={onStop} disabled={stopping}>
                {stopping ? "Stopping…" : "Stop"}
              </button>
            </>
          ) : (
            <button className="btn btn-send" onClick={submit} disabled={!sendable} title={uploading ? "Waiting for the images to finish uploading" : undefined}>
              Send
            </button>
          )}
        </div>
        {settings}
      </div>
      {dropping && (
        <div className="drop-veil" aria-hidden="true">
          Drop images to attach them
        </div>
      )}
    </footer>
  );
}
