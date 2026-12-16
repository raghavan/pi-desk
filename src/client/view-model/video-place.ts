/**
 * Where you were in each video, by its address (which carries the file's `modified`, so a video
 * that was written again starts from the beginning). The window's memory only, gone when it quits.
 * The artifacts panel is drawn anew for each thread, so this is what brings a video back to where you stopped.
 */
export type VideoPlaces = Map<string, number>;

/** Under a second in, or within a second of the end, is not a place worth coming back to. */
const EDGE_SECONDS = 1;

/** Keep the place reached in a video; at the start or the end, forget it, so it plays from the beginning. */
export function keepVideoPlace(places: VideoPlaces, src: string, time: number, duration: number, ended: boolean): void {
  const atEnd = ended || (Number.isFinite(duration) && duration > 0 && time >= duration - EDGE_SECONDS);
  if (!Number.isFinite(time) || time < EDGE_SECONDS || atEnd) places.delete(src);
  else places.set(src, time);
}

/** The place to start a video at, once its length is known; undefined is the beginning. */
export function videoPlace(places: VideoPlaces, src: string, duration: number): number | undefined {
  const time = places.get(src);
  if (time === undefined) return undefined;
  return Number.isFinite(duration) && time >= duration ? undefined : time;
}

/** The artifacts panel's width as kept in the settings: a number of pixels at least `min`, else the default (undefined). */
export function keptDockWidth(saved: string | null, min: number): number | undefined {
  if (saved === null) return undefined;
  const width = Number(saved);
  return Number.isFinite(width) && width >= min ? width : undefined;
}
