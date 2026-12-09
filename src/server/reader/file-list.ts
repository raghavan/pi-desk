/**
 * The list of files in the project, for "open by name" and for recognising
 * file names in Pi's replies.
 *
 * In a git repository this is what git tracks plus untracked files that are
 * not ignored — the same notion of "the project's files" you already have,
 * and git answers from its index without walking the tree. Elsewhere it falls
 * back to a bounded walk that skips the usual generated folders.
 */
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { runGit } from "../worktrees.ts";

export const MAX_FILES = 20_000;
const SKIPPED_FOLDERS: ReadonlySet<string> = new Set(["node_modules", ".git", "dist", "build", "out", "target", ".next", ".venv", "venv", "__pycache__", "DerivedData", ".build", "coverage"]);
const MAX_DEPTH = 12;

export async function listProjectFiles(projectDir: string): Promise<string[]> {
  const fromGit = await gitFiles(projectDir);
  const files = fromGit ?? (await walk(projectDir));
  return files.sort().slice(0, MAX_FILES);
}

function gitFiles(projectDir: string): Promise<string[] | null> {
  return new Promise((resolve) => {
    // -c: tracked, -o: untracked, --exclude-standard: honour .gitignore, -z: names separated by NUL (safe for any name).
    // Through `runGit`, so that nothing the repository's own settings name is run (see `worktrees.ts`).
    runGit(["-C", projectDir, "ls-files", "-co", "--exclude-standard", "-z"], { maxBuffer: 64 * 1024 * 1024, timeoutMs: 5000 }, (err, stdout) => {
      if (err) return resolve(null); // not a repository, or no git: use the walk
      resolve(stdout.split("\0").filter((name) => name !== ""));
    });
  });
}

async function walk(root: string): Promise<string[]> {
  const files: string[] = [];
  const queue: Array<{ dir: string; rel: string; depth: number }> = [{ dir: root, rel: "", depth: 0 }];
  while (queue.length > 0 && files.length < MAX_FILES) {
    const { dir, rel, depth } = queue.shift()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue; // unreadable folder: skip it
    }
    for (const entry of entries) {
      const path = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIPPED_FOLDERS.has(entry.name) && depth < MAX_DEPTH) queue.push({ dir: join(dir, entry.name), rel: path, depth: depth + 1 });
      } else if (entry.isFile()) {
        files.push(path);
        if (files.length >= MAX_FILES) break;
      }
    }
  }
  return files;
}
