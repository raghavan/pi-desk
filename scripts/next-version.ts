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
  for (const tag of tags) {
    const released = /^v(\d+)\.(\d+)\.(\d+)$/.exec(tag.trim());
    if (released && Number(released[1]) === major && Number(released[2]) === minor) highest = Math.max(highest, Number(released[3]));
  }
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
