/**
 * The story card's video (`view/StoryCard.tsx`): at rest it is a picture under the words, while it plays it is the
 * video alone, and stopped in the middle it is a still you may be reading, so nothing lies over it.
 */
export type StoryPhase = "rest" | "playing" | "paused";

/** Less than this far in is the beginning (see `videoPlace`, which does not come back to it either). */
const STARTED_SECONDS = 1;

export function storyPhase(video: { paused: boolean; ended: boolean; currentTime: number }): StoryPhase {
  if (video.ended) return "rest";
  if (!video.paused) return "playing";
  return video.currentTime >= STARTED_SECONDS ? "paused" : "rest";
}

/**
 * The picture shown at rest: the frame eight seconds in. Explainers fade in from an empty screen, so the first frame
 * shows nothing. A shorter video shows its last frame.
 */
export function posterSrc(src: string): string {
  return `${src}#t=8`;
}
