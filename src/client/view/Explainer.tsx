import { useEffect, useMemo, useRef, useState } from "react";
import { readingSeconds } from "../../shared/hub.ts";
import type { ExplainerAnswer } from "../../shared/hub.ts";

interface Line {
  /** `<scene id>.<beat number>`: the key of its sound. */
  id: string;
  scene: number;
  text: string;
  seconds: number;
  /** When the line starts, counted from the start of the explainer. */
  start: number;
  url: string | null;
}

const clock = (seconds: number): string => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

/**
 * Plays an explainer: scene by scene, line by line. A line that has been
 * spoken plays its sound and moves on when the sound ends; a line with no
 * sound is shown for as long as it takes to read. If someone made a finished
 * video file, that is played instead.
 */
export function Explainer({ answer, onNarrate, narrating }: { answer: ExplainerAnswer; onNarrate?: (() => void) | undefined; narrating?: boolean }) {
  const script = answer.script;
  const lines = useMemo(() => {
    const list: Line[] = [];
    let start = 0;
    script?.scenes.forEach((scene, sceneIndex) => {
      scene.beats.forEach((beat, beatIndex) => {
        const id = `${scene.id}.${beatIndex + 1}`;
        const sound = Object.hasOwn(answer.audio, id) ? answer.audio[id] : undefined;
        const seconds = sound?.seconds ?? readingSeconds(beat.text);
        list.push({ id, scene: sceneIndex, text: beat.text, seconds, start, url: sound?.url ?? null });
        start += seconds;
      });
    });
    return list;
  }, [script, answer.audio]);
  const total = lines.reduce((sum, line) => sum + line.seconds, 0);

  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  /** Seconds into the current line, for the progress bar. */
  const [within, setWithin] = useState(0);
  const audio = useRef<HTMLAudioElement | null>(null);
  /** Pictures that could not be shown (not drawn yet, or never): the scene's title stands in for them. */
  const [missing, setMissing] = useState<ReadonlySet<string>>(new Set());
  // Read again (Pi may have drawn it since): every picture gets another chance.
  useEffect(() => setMissing(new Set()), [answer]);
  const line = lines[Math.min(index, lines.length - 1)];

  // Play the current line, then go to the next. Runs again when the line or the play state changes; a line is
  // known by its id, sound and length, so reading the explainer again (after a run, a snapshot) does not restart it.
  const lineId = line?.id;
  const lineUrl = line?.url ?? null;
  const lineSeconds = line?.seconds ?? 0;
  const count = lines.length;
  useEffect(() => {
    if (!playing || lineId === undefined) return;
    // Everything this run of the effect starts is its own, and is told when it is over: a sound whose start was
    // interrupted reports that late, and must not then touch the next line's sound or timer.
    let over = false;
    let silentTimer: ReturnType<typeof setTimeout> | undefined;
    let sound: HTMLAudioElement | null = null;
    const next = () => {
      if (over) return;
      if (index + 1 < count) {
        setWithin(0);
        setIndex(index + 1);
      } else {
        setWithin(lineSeconds); // at the very end: Play then starts over
        setPlaying(false);
      }
    };
    const started = performance.now();
    const tick = setInterval(() => setWithin(Math.min(lineSeconds, sound ? sound.currentTime : (performance.now() - started) / 1000)), 200);
    /** A sound that cannot be played is a silent line, not the end of the explainer. Once. */
    const silent = () => {
      if (over || silentTimer !== undefined) return;
      sound = null;
      silentTimer = setTimeout(next, lineSeconds * 1000);
    };
    let made: HTMLAudioElement | null = null;
    if (lineUrl !== null) {
      made = new Audio(lineUrl);
      sound = made;
      audio.current = made;
      made.onended = next;
      made.onerror = silent;
      made.play().catch(silent);
    } else silentTimer = setTimeout(next, lineSeconds * 1000);
    return () => {
      over = true;
      clearInterval(tick);
      clearTimeout(silentTimer);
      if (made !== null) {
        made.onended = null;
        made.onerror = null;
        made.pause();
        if (audio.current === made) audio.current = null;
      }
    };
  }, [playing, index, lineId, lineUrl, lineSeconds, count]);

  if (answer.video !== undefined) {
    return (
      <div className="explainer">
        {/* biome-ignore lint/a11y/useMediaCaption: the video is the user's own file; its captions, if any, are in it */}
        <video className="explainer-video" src={answer.video} controls preload="metadata" />
      </div>
    );
  }
  if (!script || !line) return <p className="reader-note">{answer.problem ?? "No explainer yet."}</p>;

  const scene = script.scenes[line.scene];
  const spoken = lines.filter((l) => l.url !== null).length;
  const at = line.start + within;
  const go = (to: number) => {
    setWithin(0);
    setIndex(Math.max(0, Math.min(lines.length - 1, to)));
  };
  return (
    <div className="explainer">
      <div className="explainer-stage">
        {scene?.image !== undefined && !missing.has(scene.image) ? <img className="explainer-image" onError={() => setMissing((had) => new Set([...had, scene.image ?? ""]))} src={`${answer.base}/${encodeURIComponent(scene.image)}`} alt={`Picture for the scene "${scene.title}"`} /> : <p className="explainer-title">{scene?.title}</p>}
        <p className="explainer-caption" aria-live="polite">
          {line.text}
        </p>
      </div>
      <div className="explainer-controls">
        <button
          type="button"
          className="explainer-play"
          aria-label={playing ? "Pause" : "Play"}
          onClick={() => {
            if (!playing && index === lines.length - 1 && within >= line.seconds - 0.25) go(0); // at the end: start over
            else if (!playing) setWithin(0); // a line that was paused is said again from its start
            setPlaying(!playing);
          }}
        >
          <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16">
            {playing ? <path d="M4 3h3v10H4zM9 3h3v10H9z" fill="currentColor" /> : <path d="M5 3v10l8-5z" fill="currentColor" />}
          </svg>
        </button>
        <button type="button" className="btn btn-quiet" aria-label="Previous line" disabled={index === 0} onClick={() => go(index - 1)}>
          ‹
        </button>
        <button type="button" className="btn btn-quiet" aria-label="Next line" disabled={index >= lines.length - 1} onClick={() => go(index + 1)}>
          ›
        </button>
        <div className="explainer-bar" role="progressbar" aria-label="Position in the explainer" aria-valuemin={0} aria-valuemax={Math.round(total)} aria-valuenow={Math.round(at)}>
          <div style={{ width: `${total > 0 ? (at / total) * 100 : 0}%` }} />
        </div>
        <span className="explainer-time">
          {clock(at)} / {clock(total)}
        </span>
      </div>
      <div className="explainer-scenes" role="group" aria-label="Scenes">
        {script.scenes.map((s, sceneIndex) => {
          const first = lines.findIndex((l) => l.scene === sceneIndex);
          return (
            <button key={s.id} type="button" aria-pressed={line.scene === sceneIndex} className={line.scene === sceneIndex ? "current" : ""} onClick={() => go(first)}>
              <span className="explainer-scene-time">{clock(lines[first]?.start ?? 0)}</span>
              <span className="explainer-scene-title">{s.title}</span>
            </button>
          );
        })}
      </div>
      <p className="explainer-note">
        {spoken === lines.length ? "Narrated with Kokoro (am_fenrir), built on this Mac." : spoken === 0 ? "No narration yet: each line is shown for as long as it takes to read." : `${spoken} of ${lines.length} lines are narrated; the others are shown as captions only.`}
        {onNarrate && spoken < lines.length && (
          <>
            {" "}
            <button type="button" className="link-button" disabled={!answer.canNarrate || narrating === true || answer.narrating} title={answer.narrateProblem} onClick={onNarrate}>
              {narrating === true || answer.narrating ? "Building narration…" : "Build narration"}
            </button>
            {!answer.canNarrate && answer.narrateProblem !== undefined && <span> {answer.narrateProblem}</span>}
          </>
        )}
      </p>
    </div>
  );
}
