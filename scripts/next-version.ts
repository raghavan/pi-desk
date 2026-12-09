/**
 * Decides the version of the next published build.
 *
 *   node scripts/next-version.ts        prints e.g. 3.1.5
 *
 * Every push to main is published (see .github/workflows/release.yml), so the
 * version has to move on by itself. The rule:
 *
 *   - `package.json` names the line being worked on, e.g. 3.1.4.
 *   - If that version has not been released yet (no tag v3.1.4), it is next.
 *   - Otherwise the next one is one patch above the highest release of the
 *     same major.minor: after v3.1.4 comes 3.1.5, then 3.1.6, and so on.
 *   - A version never goes back. If a later line has been released already
 *     (v3.2.1 is out and package.json says 3.1.4 again, after a revert, say),
 *     the next one counts on from the highest release: 3.2.2. Every build is
 *     published as "Latest", and a lower number there would stop people's
 *     copies from seeing it as newer.
 *
 * To start a new line, set the version in package.json (`npm version minor`,
 * or `major`): the next build is exactly that version, and the ones after it
 * count up from there. Nothing is committed back to the repository; the
 * version is stamped into the app when it is built.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

/** Is this a plain version, three numbers with dots? */
export const isVersion = (text: string): boolean => VERSION.test(text);

/** The next version to publish, given the version in package.json and the release tags there are (e.g. "v3.1.4"). */
export function nextVersion(current: string, tags: readonly string[]): string {
  const match = VERSION.exec(current);
  if (!match) throw new Error(`The version in package.json must be three numbers, like 3.1.4, not "${current}".`);
  const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])];
  let highest = -1;
  let newest: [number, number, number] | null = null; // the highest release of any line
  for (const tag of tags) {
    const released = /^v(\d+)\.(\d+)\.(\d+)$/.exec(tag.trim());
    if (!released) continue;
    const [a, b, c] = [Number(released[1]), Number(released[2]), Number(released[3])];
    if (a === major && b === minor) highest = Math.max(highest, c);
    if (newest === null || a > newest[0] || (a === newest[0] && (b > newest[1] || (b === newest[1] && c > newest[2])))) newest = [a, b, c];
  }
  // A later line is already out: go on from there, never below it.
  if (newest !== null && (newest[0] > major || (newest[0] === major && newest[1] > minor))) return `${newest[0]}.${newest[1]}.${newest[2] + 1}`;
  return highest < patch ? current : `${major}.${minor}.${highest + 1}`;
}

/** The tags on GitHub (or wherever `origin` is). Asked there rather than locally: a build's checkout does not have them all. */
function remoteTags(root: string): string[] {
  const out = execFileSync("git", ["ls-remote", "--tags", "--refs", "origin", "v*"], { cwd: root, encoding: "utf8" });
  return out.split("\n").flatMap((line) => {
    const ref = line.split("\t")[1];
    return ref?.startsWith("refs/tags/") ? [ref.slice("refs/tags/".length)] : [];
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const current = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version;
  console.log(nextVersion(current, remoteTags(root)));
}
