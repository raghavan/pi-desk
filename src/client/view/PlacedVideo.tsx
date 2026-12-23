import { useEffect, useRef } from "react";
import type { RefObject } from "react";
import { keepVideoPlace, videoPlace } from "../view-model/video-place.ts";
import type { VideoPlaces } from "../view-model/video-place.ts";

/** One for the window: every panel, in every thread, reads and writes the same places. */
const places: VideoPlaces = new Map();

/**
 * A video that starts where you stopped it: leave the thread (or the artifact) in the middle,
 * come back, and it is at the same place, paused. Until the app quits.
 */
export function PlacedVideo({ src, className, playsInline, controls = true, videoRef, onChange }: { src: string; className: string; playsInline?: boolean; controls?: boolean; videoRef?: RefObject<HTMLVideoElement | null>; /** It started, stopped or moved. */ onChange?: () => void }) {
  const own = useRef<HTMLVideoElement>(null);
  const video = videoRef ?? own;
  useEffect(() => {
    const element = video.current;
    if (element === null) return;
    // Nothing is kept until the saved place has been put back: the 0 a new element starts at must not overwrite it.
    let placed = false;
    const keep = () => {
      if (placed) keepVideoPlace(places, src, element.currentTime, element.duration, element.ended);
    };
    const place = () => {
      if (placed) return;
      const time = videoPlace(places, src, element.duration);
      if (time !== undefined) element.currentTime = time;
      placed = true;
    };
    if (element.readyState >= HTMLMediaElement.HAVE_METADATA) place();
    element.addEventListener("loadedmetadata", place);
    element.addEventListener("timeupdate", keep);
    element.addEventListener("pause", keep);
    element.addEventListener("seeked", keep);
    element.addEventListener("ended", keep);
    return () => {
      keep();
      element.removeEventListener("loadedmetadata", place);
      element.removeEventListener("timeupdate", keep);
      element.removeEventListener("pause", keep);
      element.removeEventListener("seeked", keep);
      element.removeEventListener("ended", keep);
    };
  }, [src, video]);
  // biome-ignore lint/a11y/useMediaCaption: the file is the user's own; its captions, if any, are in it
  return <video ref={video} className={className} src={src} controls={controls} preload="metadata" playsInline={playsInline} onPlay={onChange} onPause={onChange} onEnded={onChange} onSeeked={onChange} onTimeUpdate={onChange} />;
}
