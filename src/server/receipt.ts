/**
 * How far a thread's work got, read from what is there: the tool calls Pi
 * made, and git. See `shared/receipt.ts` for what each part means.
 *
 * A thread's folder does not say where its work is: Pi often makes a worktree
 * in the middle of a thread and works there. The paths it edited do say, so
 * they are what git is asked about.
 */
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { checkName, checkOutcome, isCheckCommand, isCodeFile } from "../shared/checks.ts";
import type { Receipt, ReceiptCheck, ReceiptMerge } from "../shared/receipt.ts";
import type { AppState } from "../shared/state/app-state.ts";
import { ask, currentBranch } from "./worktrees.ts";

/** More files than this are counted by git no further, and the page lists no more. */
const MAX_FILES = 200;

/** The files Pi changed and the last check after the last change of code. Null when it changed none. */
export function workOf(state: Pick<AppState, "timeline" | "tools">, cwd: string, home: string, counts: (path: string) => boolean = () => true): { files: string[]; check: ReceiptCheck | null } | null {
  const files = new Set<string>();
  let check: ReceiptCheck | null = null;
  for (const item of state.timeline) {
    if (item.kind !== "assistant") continue;
    for (const block of item.blocks) {
      if (block.type !== "toolCall") continue;
      const run = Object.hasOwn(state.tools, block.toolCallId) ? state.tools[block.toolCallId] : undefined;
      if (run === undefined || run.permission === "denied" || run.permission === "blocked") continue;
      const args = (run.args ?? block.args) as Record<string, unknown> | null | undefined;
      if ((block.name === "edit" || block.name === "write") && run.status === "done" && typeof args?.["path"] === "string") {
        const given = args["path"].replace(/^@/, "");
        const path = given.startsWith("~/") ? resolve(home, given.slice(2)) : isAbsolute(given) ? given : resolve(cwd, given);
        if (!counts(path)) continue;
        files.add(path);
        if (isCodeFile(path)) check = { outcome: "none" };
      } else if (block.name === "bash" && check !== null && (run.status === "done" || run.status === "error") && isCheckCommand(args?.["command"])) {
        const command = args!["command"] as string;
        // A stored session keeps no exit code, only the line Pi ends a failure with. An error without it was cut
        // short (you stopped it, or it ran out of time), which says nothing about the code.
        const outcome = run.status === "done" ? checkOutcome(command, "well", run.pipefail === true) : (run.exitCode ?? 0) !== 0 || /Command exited with code \d+\s*$/.test(run.output) ? checkOutcome(command, "badly", false) : "unknown";
        check = { outcome, name: checkName(command) ?? "check", command };
      }
    }
  }
  return files.size === 0 ? null : { files: [...files].slice(0, MAX_FILES), check };
}

interface Place {
  /** The checkout's folder, and the repository's main one. */
  top: string;
  main: string;
  files: string[];
}

export interface ReceiptOptions {
  cwd: string;
  home: string;
  /** Files under these are not work on a project: the knowledge base. */
  leaveOut: readonly string[];
  /** Pi Desk's own folder, and the commit it was at when this server started. */
  own?: { folder: string; commit: string } | undefined;
}

export async function receiptOf(state: Pick<AppState, "timeline" | "tools">, options: ReceiptOptions): Promise<Receipt | null> {
  const left = options.leaveOut.map(real);
  const work = workOf(state, options.cwd, options.home, (path) => !left.some((folder) => inside(folder, nearestReal(path))));
  if (work === null) return null;
  const { files, check } = work;
  const places = await placesOf(files);
  const found = await Promise.all(places.map((place) => mergeOf(place, options.own)));
  // Work in several repositories is as far as the part that is furthest behind.
  const order = ["uncommitted", "unmerged", "merged"];
  const known = found.filter((entry) => entry !== null);
  const last = known.sort((a, b) => order.indexOf(a.merge.state) - order.indexOf(b.merge.state))[0];
  const complete = places.reduce((sum, place) => sum + place.files.length, 0) === files.length && known.length === places.length;
  const ran = known.map((entry) => entry.running).filter((running) => running !== null);
  // Notes in a folder of their own: nothing to check and nowhere to merge, so nothing to say.
  if (check === null && last === undefined) return null;
  return {
    files: files.map((path) => ({ path, name: basename(path) })),
    ...(last?.branch !== undefined ? { branch: last.branch } : {}),
    check,
    // One part git cannot speak for, and "merged" would be a guess about it.
    merge: last === undefined || (!complete && last.merge.state === "merged") ? null : last.merge,
    running: last?.merge.state === "merged" && complete && ran.length > 0 ? ran.every(Boolean) : null,
  };
}

/** The checkouts the files are in. A file whose folder is gone, or that is in no repository, is in none. */
async function placesOf(files: readonly string[]): Promise<Place[]> {
  const byFolder = new Map<string, string[]>();
  for (const path of files) byFolder.set(dirname(path), [...(byFolder.get(dirname(path)) ?? []), path]);
  const places = new Map<string, Place>();
  await Promise.all(
    [...byFolder].map(async ([folder, paths]) => {
      if (!existsSync(folder)) return;
      const top = (await ask(folder, ["rev-parse", "--show-toplevel"]))?.trim();
      if (!top) return;
      const main = /^worktree (.+)$/m.exec((await ask(top, ["worktree", "list", "--porcelain"])) ?? "")?.[1];
      if (main === undefined) return;
      const place = places.get(top) ?? { top, main, files: [] };
      place.files.push(...paths.map((path) => resolve(real(folder), basename(path))));
      places.set(top, place);
    }),
  );
  return [...places.values()];
}

async function mergeOf(place: Place, own: ReceiptOptions["own"]): Promise<{ merge: ReceiptMerge; branch: string | undefined; running: boolean | null } | null> {
  const into = await currentBranch(place.main);
  if (into === undefined || into.startsWith("(")) return null; // no branch there to merge into
  const [branch, status] = await Promise.all([currentBranch(place.top), ask(place.top, ["status", "--porcelain", "--untracked-files=all", "--", ...place.files.map((path) => `:(literal)${relative(place.top, path)}`)])]);
  if (status === null) return null;
  if (status.trim() !== "") return { merge: { into, state: "uncommitted" }, branch, running: null };
  if (place.top !== place.main) {
    const behind = Number((await ask(place.top, ["rev-list", "--count", `refs/heads/${into}..HEAD`]))?.trim() || NaN);
    if (Number.isNaN(behind)) return null;
    if (behind > 0) return { merge: { into, state: "unmerged", commits: behind }, branch, running: null };
  }
  return { merge: { into, state: "merged" }, branch, running: own !== undefined && real(own.folder) === place.main ? await runs(place, own.commit) : null };
}

/** Was the last commit that touched these files there when Pi Desk started? */
async function runs(place: Place, started: string): Promise<boolean | null> {
  const last = (await ask(place.top, ["log", "-1", "--format=%H", "HEAD", "--", ...place.files.map((path) => `:(literal)${relative(place.top, path)}`)]))?.trim();
  if (!last) return null;
  const missing = (await ask(place.top, ["rev-list", "--count", `${started}..${last}`]))?.trim();
  return missing === undefined ? null : missing === "0";
}

/** The commit a folder is at, for `own`. Undefined when it is not the top of a repository (the downloaded app). */
export async function commitOf(folder: string): Promise<string | undefined> {
  if (!existsSync(resolve(folder, ".git"))) return undefined;
  return (await ask(folder, ["rev-parse", "HEAD"]))?.trim() || undefined;
}

const inside = (folder: string, path: string): boolean => path === folder || path.startsWith(`${folder}/`);

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** A path with its links followed as far as it exists. */
function nearestReal(path: string): string {
  const folder = dirname(path);
  return existsSync(folder) ? resolve(real(folder), basename(path)) : path;
}
