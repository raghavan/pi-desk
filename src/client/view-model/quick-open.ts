/**
 * Ranking for "open by name": type a few characters, get the files they most
 * plausibly mean. A file matches when the typed characters appear in its path
 * in order (not necessarily next to each other), ignoring case.
 *
 * The score rewards what people usually mean: characters in the file name
 * rather than the folders, at the start of a word, and next to each other.
 * It is a single pass per file, so thousands of files rank within a keystroke.
 */

export interface Ranked {
  path: string;
  score: number;
}

const isBoundary = (ch: string | undefined) => ch === undefined || ch === "/" || ch === "-" || ch === "_" || ch === "." || ch === " ";

/** Where each typed character lands, taking the earliest possible place from `start` on. `null` if they do not all fit. */
function forward(query: string, lower: string, start: number): number[] | null {
  const at: number[] = [];
  let from = start;
  for (const ch of query) {
    const found = lower.indexOf(ch, from);
    if (found === -1) return null;
    at.push(found);
    from = found + 1;
  }
  return at;
}

/** The same, taking the latest possible place: the end of what was typed lands in the file name, the start in the folders. */
function backward(query: string, lower: string): number[] | null {
  const at: number[] = [];
  let before = lower.length - 1;
  for (let i = query.length - 1; i >= 0; i--) {
    const found = lower.lastIndexOf(query[i] as string, before);
    if (found === -1) return null;
    at.unshift(found);
    before = found - 1;
  }
  return at;
}

function scoreOf(at: readonly number[], lower: string, nameStart: number): number {
  let score = 0;
  let previous = -2;
  for (const index of at) {
    score += 1;
    if (index >= nameStart) score += 2; // in the name, not the folders
    if (index === previous + 1) score += 3; // next to the previous match
    if (isBoundary(lower[index - 1])) score += index === nameStart ? 6 : 3; // start of the name, or of a word
    previous = index;
  }
  return score - lower.length * 0.01; // on a tie, the shorter path
}

/**
 * Score one path against the typed text, or `null` if it does not match. Both are compared in lower case.
 *
 * There can be many ways to fit the same characters into a path. Two are
 * tried and the better kept: all of them inside the file name, and the
 * latest fit over the whole path ("ios reader" → the folder, then the name).
 */
export function scorePath(query: string, path: string): number | null {
  if (query === "") return 0;
  const lower = path.toLowerCase();
  const nameStart = lower.lastIndexOf("/") + 1;
  const fits = [forward(query, lower, nameStart), backward(query, lower)].filter((at): at is number[] => at !== null);
  if (fits.length === 0) return null;
  return Math.max(...fits.map((at) => scoreOf(at, lower, nameStart)));
}

export function rankFiles(query: string, files: readonly string[], limit = 50): Ranked[] {
  const typed = query.trim().toLowerCase().replaceAll(" ", "");
  const ranked: Ranked[] = [];
  for (const path of files) {
    const score = scorePath(typed, path);
    if (score !== null) ranked.push({ path, score });
  }
  // With nothing typed, keep the project's own order; otherwise best first, ties by name.
  if (typed !== "") ranked.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return ranked.slice(0, limit);
}
