import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { ThreadInfo } from "../../shared/hub.ts";
import { MAX_DONE_WHEN_CHARS, MAX_INTENT_CHARS, MAX_INTENT_WORDS, countWords } from "../../shared/intent.ts";
import type { IntentAction, ThreadIntent } from "../../shared/intent.ts";
import type { Connection } from "../net/connection.ts";
import { posterSrc, storyPhase } from "../view-model/story.ts";
import type { StoryPhase } from "../view-model/story.ts";
import { PlacedVideo } from "./PlacedVideo.tsx";

export interface StoryVideo {
  src: string;
  title: string;
  /** "saved 4 min ago" */
  detail: string;
}

/** Sends what you chose. A refusal is kept to be shown where you chose it. */
function useIntentAct(thread: ThreadInfo, connection: Connection) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Says whether it was done. */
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
  return { busy, error, setError, act };
}
type Act = ReturnType<typeof useIntentAct>;

const focusMessageBox = () => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message to Pi"]')?.focus();

/** The buttons for whatever the intent asks: a question first, then Pi's change, then its suggestion. */
function Choices({ intent, act: { busy, act }, short = false }: { intent: ThreadIntent; act: Act; short?: boolean }) {
  const pill = (label: string, action: IntentAction, title?: string, primary = false): ReactNode => (
    <button key={label} type="button" className={`intent-pill${primary ? " primary" : ""}`} disabled={busy} title={title} onClick={() => void act(action)}>
      {label}
    </button>
  );
  const split = short ? "Split" : "Split into new thread";
  if (intent.question !== undefined) {
    return (
      <div className="intent-actions">
        {intent.question.options.map((option) => pill(option, { action: "answer", answer: option }))}
        <button type="button" className="intent-pill" disabled={busy} onClick={() => void act({ action: "dismiss-question" }).then((done) => done && focusMessageBox())}>
          Type my own…
        </button>
      </div>
    );
  }
  if (intent.changed !== undefined) {
    return (
      <div className="intent-actions">
        {pill("Keep new", { action: "keep" }, undefined, true)}
        {pill("Undo", { action: "undo" }, "Back to the goal and the title before. They are then yours: Pi does not change them again")}
        {pill(split, { action: "split" }, "Branch this thread for the new goal; this one goes back to its own")}
      </div>
    );
  }
  if (intent.suggestion === undefined) return null;
  return (
    <div className="intent-actions">
      {pill(short ? "Use this" : "Use Pi's wording", { action: "accept" }, undefined, true)}
      {pill("Keep mine", { action: "keep-mine" }, "This detour is on purpose: Pi does not suggest it again until the work moves")}
      {pill(split, { action: "split" }, "Branch this thread for the detour; your goal here stays")}
    </div>
  );
}

/**
 * The top of the artifacts panel: what this conversation is for (`shared/intent.ts`), over its latest video.
 *
 * At rest the sentence lies over the lower part of the video. While the video plays the words are gone; stopped in the
 * middle, the picture stays whole and the words are under it. A thread with no video has the same card with the words alone.
 *
 * It asks for you only when Pi changed its own intent (Keep new / Undo / Split), when Pi thinks the work moved away
 * from yours (a suggestion under your words), or when Pi could not tell what you want (a question with answers). A
 * suggestion you passed over by sending another message folds into the mark on the chip; click it to see it again.
 *
 * Click the sentence to write it yourself. From then on it is yours: Pi can point out drift but never rewrites it.
 */
export function StoryCard({ thread, connection, video }: { thread: ThreadInfo; connection: Connection; video?: StoryVideo | undefined }) {
  const intent = thread.intent;
  const [editing, setEditing] = useState(false);
  const [unfolded, setUnfolded] = useState(false);
  const [phase, setPhase] = useState<StoryPhase>("rest");
  const acting = useIntentAct(thread, connection);
  const { busy, error, setError, act } = acting;
  // Another video starts at rest.
  const src = video?.src;
  useEffect(() => setPhase("rest"), [src]);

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

  const problem = error !== null && (
    <p className="intent-error" role="alert">
      {error}
    </p>
  );
  const { changed, suggestion, question } = intent ?? {};
  const asked = question !== undefined && intent !== undefined && (
    <div className="intent-card" role="group" aria-label="Pi asks">
      <span className="intent-card-label">Pi asks</span>
      <p className="intent-card-text">{question.text}</p>
      <Choices intent={intent} act={acting} />
    </div>
  );
  if (intent === undefined || intent.text === "") {
    return (
      <section className="story" aria-label="What this thread is for">
        <div className="story-words">
          <p className="intent-sub">Pi writes what this thread is for once it knows what you want.</p>
          <div className="intent-actions">
            <button type="button" className="intent-pill" onClick={() => setEditing(true)}>
              Write it yourself
            </button>
          </div>
          {asked}
          {problem}
        </div>
      </section>
    );
  }

  const folded = suggestion !== undefined && !thread.intentAsks && !unfolded;
  const asks = question !== undefined || changed !== undefined || (suggestion !== undefined && !folded);
  const who = intent.by === "you" ? "Yours" : "Set by Pi";
  // Without what the question adds, so its buttons are not drawn twice.
  const { question: _question, ...rest } = intent;
  return (
    <section className={`story${video ? ` story-${phase}` : ""}`} aria-label="What this thread is for">
      {video && <StoryPlayer key={video.src} video={video} phase={phase} onPhase={setPhase} />}
      {(video === undefined || phase !== "playing" || asks) && (
        <div className="story-words">
          {changed !== undefined ? (
            <span className="intent-chip warn">
              <span aria-hidden="true">⇄</span> Goal changed
            </span>
          ) : folded ? (
            <button type="button" className="intent-chip drifting" title="Pi thinks the work has moved on from this. Show its suggestion" onClick={() => setUnfolded(true)}>
              <span className="intent-dot" aria-hidden="true" /> {who} · moved on
            </button>
          ) : (
            <span className="intent-chip">
              <span className="intent-dot" aria-hidden="true" /> {who}
            </span>
          )}
          <button type="button" className="intent-title" title="Click to write it yourself" onClick={() => setEditing(true)}>
            {intent.text}
          </button>
          {changed !== undefined ? (
            <>
              <p className="intent-sub">
                was: <span className="intent-was">{changed.from}</span>
              </p>
              {changed.reason !== undefined && <p className="intent-sub">Why: {changed.reason}</p>}
              <Choices intent={rest} act={acting} />
            </>
          ) : (
            intent.doneWhen !== undefined && <p className="intent-sub">Done when: {intent.doneWhen}</p>
          )}
          {changed === undefined && suggestion !== undefined && !folded && (
            <div className="intent-card" role="group" aria-label="Pi's suggestion">
              <span className="intent-card-label">Your recent work looks like</span>
              <p className="intent-card-text">{suggestion.text}</p>
              {suggestion.reason !== undefined && <p className="intent-sub">Why: {suggestion.reason}</p>}
              <Choices intent={rest} act={acting} />
            </div>
          )}
          {asked}
          {problem}
          {video && (
            <p className="story-caption">
              {video.title} · {video.detail}
            </p>
          )}
        </div>
      )}
    </section>
  );
}

/** The card's video. At rest it is a picture with a play button; once started it has the player's own controls. */
function StoryPlayer({ video, phase, onPhase }: { video: StoryVideo; phase: StoryPhase; onPhase: (phase: StoryPhase) => void }) {
  const player = useRef<HTMLVideoElement>(null);
  const [done, setDone] = useState(0);
  const look = () => {
    const element = player.current;
    if (element === null) return;
    onPhase(storyPhase(element));
    setDone(element.duration > 0 ? element.currentTime / element.duration : 0);
  };
  return (
    <div className="story-video">
      <PlacedVideo className="explainer-video" src={video.src} playsInline videoRef={player} controls={phase !== "rest"} onChange={look} />
      {phase === "rest" && (
        <>
          {/* biome-ignore lint/a11y/useMediaCaption: a still picture of the video under it */}
          <video className="story-poster" src={posterSrc(video.src)} muted preload="metadata" playsInline aria-hidden="true" tabIndex={-1} />
          <button type="button" className="story-play" aria-label={`Play ${video.title}`} title={`Play ${video.title}`} onClick={() => void player.current?.play().catch(() => undefined)}>
            <svg aria-hidden="true" width="20" height="20" viewBox="0 0 16 16">
              <path d="M5 3v10l8-5z" fill="currentColor" />
            </svg>
          </button>
        </>
      )}
      {/* Stopped in the middle, the player shows its own. */}
      {phase !== "paused" && (
        <span className="story-bar" aria-hidden="true">
          <i style={{ width: `${done * 100}%` }} />
        </span>
      )}
    </div>
  );
}

/**
 * On top of the message box while the artifacts panel is closed: what the intent asks, in a line. It never holds
 * anything up. Your next message puts it away, and the choices then wait in the panel.
 */
export function GoalRow({ thread, connection }: { thread: ThreadInfo; connection: Connection }) {
  const acting = useIntentAct(thread, connection);
  const { intent } = thread;
  if (intent === undefined || !thread.intentAsks) return null;
  const { question, changed, suggestion } = intent;
  const [label, text] = question ? ["Pi asks:", question.text] : changed ? ["⇄ Goal changed:", intent.title ?? intent.text] : ["⇄ Moved on to:", suggestion?.title ?? suggestion?.text];
  return (
    <div className="goal-row" role="group" aria-label="What this thread is for">
      <span className="goal-row-text" title={question ? undefined : changed ? intent.text : suggestion?.text}>
        <span className="goal-row-label">{label}</span> {text}
      </span>
      <Choices intent={intent} act={acting} short />
      {acting.error !== null && (
        <p className="intent-error" role="alert">
          {acting.error}
        </p>
      )}
    </div>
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
    <section className="story editing" aria-label="Write the intent of this thread">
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
