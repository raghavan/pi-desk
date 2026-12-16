import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { folderName, parsePromptNotes } from "../../shared/folders.ts";
import { blobPath } from "../../shared/images.ts";
import type { ImageRef } from "../../shared/images.ts";
import type { PermissionChoice } from "../../shared/permission-wire.ts";
import { questionPlace } from "../view-model/tool-card.ts";
import type { AssistantItem, Block, PermissionRequest, RunState, TimelineItem, ToolRun } from "../../shared/state/app-state.ts";
import { describeViewing, parseViewing } from "../../shared/viewing.ts";
import type { ReaderTarget } from "../state/reader-reducer.ts";
import { LinkedText } from "./FileLink.tsx";
import type { FileIndex } from "../view-model/linkify.ts";
import { Markdown } from "./Markdown.tsx";
import { placeOf, scrollTarget } from "../view-model/reading-place.ts";
import type { ReadingPlace } from "../view-model/reading-place.ts";
import { ToolCard } from "./ToolCard.tsx";

type Tools = Record<string, ToolRun>;
type OnPermission = (requestId: string, choice: PermissionChoice) => void;
type OnOpenFile = (target: ReaderTarget) => void;

export interface TimelineProps {
  items: TimelineItem[];
  tools: Tools;
  permissions: PermissionRequest[];
  cwd: string;
  /** The conversation has no project folder (see `ProjectInfo.noFolder`). */
  noFolder?: boolean;
  run: RunState | null;
  loaded: boolean;
  onPermission: OnPermission;
  /** An answer to a permission question is on its way to the server and has no result yet. */
  answering: boolean;
  onOpenFile: OnOpenFile;
  /** The project's files, for recognising file names in replies. `null` until listed. */
  fileIndex: FileIndex | null;
  /** Where you were reading when you last left this thread; without it the conversation opens at the end. */
  place?: ReadingPlace;
  /** Told where you are reading whenever you scroll, so a later visit returns there. */
  onPlace?: (place: ReadingPlace) => void;
}

export function Timeline(props: TimelineProps) {
  const { items, tools, permissions, cwd, run, loaded, onPermission, answering, onOpenFile, fileIndex, noFolder } = props;
  const scroller = useRef<HTMLDivElement>(null);
  const place = useRef<ReadingPlace>(props.place ?? { top: 0, following: true });
  const onPlace = useRef(props.onPlace);
  onPlace.current = props.onPlace;
  // The conversation is on screen at its place. False while it loads or is hidden (another view is shown):
  // then the scroller has nothing to say, and when it is shown again it goes back to where you were.
  const placed = useRef(false);

  // Follow new output only while the user is at the bottom. Scrolling up to
  // read earlier text must not be fought by the stream.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onScroll = () => {
      const now = placeOf(el);
      if (now === null || !placed.current) return;
      place.current = now;
      onPlace.current?.(now);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, []);

  // Your own new message is always shown: sending while scrolled up goes back to the end and follows again.
  let newestOwn: string | undefined;
  for (let i = items.length - 1; i >= 0 && newestOwn === undefined; i--) if (items[i]?.kind === "user") newestOwn = items[i]?.id;
  const shownOwn = useRef(newestOwn);

  useLayoutEffect(() => {
    const el = scroller.current;
    // Only once the conversation is on screen: a thread that is still loading has not "sent" what it then shows.
    if (shownOwn.current !== newestOwn) {
      if (shownOwn.current !== undefined) place.current = { ...place.current, following: true };
      shownOwn.current = newestOwn;
    }
    if (!el) return;
    if (!loaded || items.length === 0 || placeOf(el) === null) {
      placed.current = false;
      return;
    }
    // Shown again (a thread you come back to, or the conversation after the library): where you left it.
    if (place.current.following || !placed.current) el.scrollTop = scrollTarget(place.current, el);
    placed.current = true;
  });

  const busy = run !== null && run.phase !== "idle";
  const waiting = busy && !items.some((it) => it.kind === "assistant" && it.status === "streaming");
  const lastId = items[items.length - 1]?.id;

  return (
    <div className="timeline" ref={scroller}>
      <div className="column" role="log" aria-live="polite">
        {loaded && items.length === 0 && <p className="empty">{noFolder ? "Ask Pi anything to begin. Add a folder under the message box when Pi should work with files." : "Ask Pi something about this project to begin."}</p>}
        {items.map((item) => (
          <Item key={item.id} item={item} tools={tools} permissions={permissions} cwd={cwd} live={busy && item.id === lastId} onPermission={onPermission} answering={answering} onOpenFile={onOpenFile} fileIndex={fileIndex} />
        ))}
        {waiting && run && <RunLine run={run} asking={permissions.length > 0} />}
      </div>
    </div>
  );
}

interface ItemProps {
  item: TimelineItem;
  tools: Tools;
  permissions: PermissionRequest[];
  onPermission: OnPermission;
  answering: boolean;
  onOpenFile: OnOpenFile;
  fileIndex: FileIndex | null;
  cwd: string;
  /** This is the newest item and a run is in progress. */
  live: boolean;
}

/**
 * Memoized: an item re-renders only when something it draws changed. The
 * reducer replaces just the objects it changes (one streaming message, one
 * tool run) and keeps every other object identical, so comparing by identity
 * is enough — a long conversation does not re-render on every token or on
 * every line of a command's output.
 */
const Item = memo(function Item({ item, tools, permissions, onPermission, answering, onOpenFile, fileIndex, cwd, live }: ItemProps) {
  switch (item.kind) {
    case "user":
      return (
        <div className="msg msg-user">
          <span className="gutter" aria-hidden="true">
            &gt;
          </span>
          <UserBody text={item.text} note={item.note} images={item.images} onOpenFile={onOpenFile} />
        </div>
      );
    case "assistant":
      return <Assistant item={item} tools={tools} permissions={permissions} onPermission={onPermission} answering={answering} onOpenFile={onOpenFile} fileIndex={fileIndex} cwd={cwd} live={live} />;
    case "notice":
      return <div className={`notice notice-${item.level}`}>{item.text}</div>;
  }
}, sameItem);

function sameItem(a: ItemProps, b: ItemProps): boolean {
  if (a.item !== b.item || a.live !== b.live || a.cwd !== b.cwd) return false;
  // Questions open and close a few times per run, not per token: no need to be clever.
  if (a.permissions !== b.permissions || a.onPermission !== b.onPermission || a.answering !== b.answering || a.onOpenFile !== b.onOpenFile || a.fileIndex !== b.fileIndex) return false;
  if (a.tools === b.tools || a.item.kind !== "assistant") return true;
  return a.item.blocks.every((block) => block.type !== "toolCall" || a.tools[block.toolCallId] === b.tools[block.toolCallId]);
}

/** Your message: the "viewing" header, if it has one, as a chip that leads back to that place. */
/** One attached image, as large as the window allows. Click or Esc closes it. */
function Lightbox({ image, onClose }: { image: ImageRef; onClose: () => void }) {
  useEffect(() => {
    // Registered for the capture phase and stopped there, so Esc closes the
    // picture and does not also reach the handler that stops a run.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopImmediatePropagation();
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);
  return (
    <div className="lightbox" role="dialog" aria-modal="true" aria-label="Attached image" onClick={onClose}>
      <img src={blobPath(image.ref)} alt="Attached image, enlarged" />
    </div>
  );
}

function UserBody({ text, note: given, images, onOpenFile }: { text: string; note: string | undefined; images: ImageRef[] | undefined; onOpenFile: OnOpenFile }) {
  // What Pi was told about added folders and the thread's memory is drawn as labels, like the viewing header.
  // It comes with the prompt as a context message of its own (`given`); in older sessions it is in front of the text.
  const note = parsePromptNotes(given === undefined ? text : `${given}\n\n${text}`);
  const { viewing, message } = parseViewing(note.message);
  const [enlarged, setEnlarged] = useState<ImageRef | null>(null);
  return (
    <div className="body">
      {note.folders && (
        <span className="viewing-chip sent folder-note" title={note.folders.join("\n")}>
          <span className="viewing-label">folders</span>
          {note.folders.length === 0 ? "none" : note.folders.map(folderName).join(", ")}
        </span>
      )}
      {note.memory && (
        <span className="viewing-chip sent folder-note" title={[note.memory.work !== undefined ? `Pi keeps this thread's notes and artifacts in ${note.memory.work}` : "", note.memory.notes !== undefined ? `Pi may read the project's notes in ${note.memory.notes}` : ""].filter(Boolean).join("\n")}>
          <span className="viewing-label">memory</span>
          {note.memory.work !== undefined ? folderName(note.memory.work) : `${folderName(note.memory.notes ?? "")} notes`}
        </span>
      )}
      {images && images.length > 0 && (
        <div className="msg-images">
          {images.map((image, i) => (
            <button key={image.ref} type="button" className="msg-image" title="Show larger" onClick={() => setEnlarged(image)}>
              <img src={blobPath(image.ref)} alt={`Attached image ${i + 1}`} loading="lazy" />
            </button>
          ))}
        </div>
      )}
      {enlarged && <Lightbox image={enlarged} onClose={() => setEnlarged(null)} />}
      {viewing && (
        <button type="button" className="viewing-chip sent" title="Open this place in the reader" onClick={() => onOpenFile({ path: viewing.path, line: viewing.startLine })}>
          <span className="viewing-label">viewing</span>
          {describeViewing(viewing)}
        </button>
      )}
      <LinkedText text={message} />
    </div>
  );
}

function Assistant({ item, tools, permissions, onPermission, answering, onOpenFile, fileIndex, cwd, live }: ItemProps & { item: AssistantItem }) {
  const visible = item.blocks.filter((b) => b.type !== "text" || b.text !== "");
  const toolsOnly = visible.length > 0 && visible.every((b) => b.type === "toolCall");
  // The step's calls in order, for telling a new question from the one just answered.
  const calls = item.blocks.flatMap((b) => (b.type === "toolCall" ? [{ id: b.toolCallId, run: Object.hasOwn(tools, b.toolCallId) ? tools[b.toolCallId] : undefined }] : []));
  const placeOf = (request: PermissionRequest) =>
    questionPlace(
      calls.map(({ run }) => ({ permission: run?.permission, started: run !== undefined })),
      calls.findIndex((c) => c.id === request.toolCallId),
      request.also?.length ?? 0,
    );
  return (
    <div className={`msg msg-assistant is-${item.status}${toolsOnly ? " tools-only" : ""}`}>
      <span className="gutter" aria-hidden="true">
        ●
      </span>
      <div className="body">
        {visible.map((block, index) =>
          block.type === "toolCall" ? (
            <ToolCard
              key={index}
              block={block}
              run={Object.hasOwn(tools, block.toolCallId) ? tools[block.toolCallId] : undefined}
              messageStatus={item.status}
              live={live}
              cwd={cwd}
              permission={permissions.find((p) => p.toolCallId === block.toolCallId)}
              place={permissions.filter((p) => p.toolCallId === block.toolCallId).map(placeOf)[0]}
              onPermission={onPermission}
              answering={answering}
              onOpenFile={onOpenFile}
            />
          ) : (
            <BlockView key={index} block={block} fileIndex={fileIndex} onOpenFile={onOpenFile} />
          ),
        )}
        {item.status === "streaming" && <span className="caret" aria-hidden="true" />}
        {item.status === "aborted" && <div className="ending">Stopped by you.</div>}
        {item.status === "interrupted" && <div className="ending">The response was cut off.</div>}
        {item.status === "error" && <div className="ending ending-error">{item.errorMessage ?? "The model returned an error."}</div>}
      </div>
    </div>
  );
}

function BlockView({ block, fileIndex, onOpenFile }: { block: Exclude<Block, { type: "toolCall" }>; fileIndex: FileIndex | null; onOpenFile: OnOpenFile }) {
  switch (block.type) {
    case "text":
      return (
        <div className="text">
          <Markdown text={block.text} fileIndex={fileIndex} onOpenFile={onOpenFile} />
        </div>
      );
    case "thinking":
      return block.text.trim() === "" ? null : <div className="thinking">{block.text}</div>;
  }
}

function RunLine({ run, asking }: { run: Exclude<RunState, { phase: "idle" }>; asking: boolean }) {
  const text = asking
    ? "Waiting for your answer above."
    : run.phase === "retrying"
      ? `The model call failed (${run.errorMessage}). Retrying, attempt ${run.attempt} of ${run.maxAttempts}…`
      : run.phase === "compacting"
        ? "Summarizing earlier conversation to free up context…"
        : "Working…";
  return (
    <div className="msg msg-assistant runline">
      <span className="gutter pulse" aria-hidden="true">
        ●
      </span>
      <div className="body">{text}</div>
    </div>
  );
}
