/**
 * Reads files for the reader pane.
 *
 * The local server must not become a way for a web page to read arbitrary
 * files, so this applies the same rule as the permission gate, with the same
 * code (`resolveInProject`): inside the project folder only, judged after
 * following symlinks. One read-only exception: TypeScript's own library
 * declarations, so that "go to definition" on `Array` or `Promise` can show
 * where they are declared.
 */
import { readFileSync, realpathSync, statSync } from "node:fs";
import { relative, sep } from "node:path";
import { resolveInProject } from "../../pi-extension/policy.ts";

/** Larger files are refused: an editor pane is the wrong tool for them. */
export const MAX_FILE_BYTES = 2 * 1024 * 1024;

/** A refusal or failure the user should see as is. */
export class FileError extends Error {
  override readonly name = "FileError";
}

export interface ReadFile {
  path: string;
  displayPath: string;
  text: string;
}

export class FileService {
  private readonly projectDir: string;
  private readonly extraRoots: string[];
  /** Folders the user added to the conversation: readable like the project. */
  private folders: readonly string[] = [];

  /** @param extraRoots folders outside the project that may be read too (already-trusted, read-only material). */
  constructor(projectDir: string, extraRoots: readonly string[] = []) {
    this.projectDir = projectDir;
    this.extraRoots = extraRoots.map((root) => {
      try {
        return realpathSync(root);
      } catch {
        return root;
      }
    });
  }

  setFolders(folders: readonly string[]): void {
    this.folders = [...folders];
  }

  /** Where `raw` leads, if the reader may open it. Throws `FileError` otherwise. */
  resolve(raw: string): string {
    const checked = resolveInProject(raw, { cwd: this.projectDir, folders: this.folders });
    if (checked.inside) return checked.path;
    if (this.inExtraRoot(raw)) return realpathSync(raw);
    throw new FileError(`${raw} is outside the project folder, so the reader will not open it.`);
  }

  read(raw: string): ReadFile {
    const path = this.resolve(raw);
    let size: number;
    try {
      const stat = statSync(path);
      if (stat.isDirectory()) throw new FileError(`${this.display(path)} is a folder.`);
      size = stat.size;
    } catch (err) {
      if (err instanceof FileError) throw err;
      throw new FileError(`${this.display(path)} does not exist or cannot be read.`);
    }
    if (size > MAX_FILE_BYTES) throw new FileError(`${this.display(path)} is too large to show (${Math.round(size / 1024)} KB).`);
    const bytes = readFileSync(path);
    // A NUL byte early on is the usual sign of a binary file.
    if (bytes.subarray(0, 8192).includes(0)) throw new FileError(`${this.display(path)} is not a text file.`);
    return { path, displayPath: this.display(path), text: bytes.toString("utf8") };
  }

  /** The path as shown to the user: relative to the project when inside it. */
  display(path: string): string {
    const rel = relative(this.projectDir, path);
    return rel !== "" && !rel.startsWith("..") && !rel.startsWith(sep) ? rel : path;
  }

  private inExtraRoot(raw: string): boolean {
    try {
      const real = realpathSync(raw);
      return this.extraRoots.some((root) => real.startsWith(root + sep));
    } catch {
      return false;
    }
  }
}
