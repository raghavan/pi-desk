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
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { sniffImageType } from "../../shared/images.ts";
import { evaluate, resolveInProject } from "../../pi-extension/policy.ts";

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
  private outside: () => { on: boolean; sealed: readonly string[] } = () => ({ on: false, sealed: [] });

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

  /**
   * Asked on each read: is "read anywhere" on, and which places are sealed?
   * When it is on the reader opens what Pi's own reading tools may open, by
   * the same rule (`policy.ts`), so a file Pi read outside the thread's
   * folders can be looked at too. Places that hold secrets stay closed.
   */
  setOutside(outside: () => { on: boolean; sealed: readonly string[] }): void {
    this.outside = outside;
  }

  /** Where `raw` leads, if the reader may open it. Throws `FileError` otherwise. */
  resolve(given: string): string {
    // "~/notes/a.md", as file names are often written: the home folder.
    const raw = given === "~" || given.startsWith("~/") ? homedir() + given.slice(1) : given;
    // Sealed places (Pi Desk's own files, a knowledge base folder's `traces`) are closed whatever folder they are in.
    const outside = this.outside();
    const checked = resolveInProject(raw, { cwd: this.projectDir, folders: this.folders, sealed: outside.sealed });
    if (checked.inside) return checked.path;
    if (this.inExtraRoot(raw)) return realpathSync(raw);
    if (outside.on) {
      const verdict = evaluate("read", { path: raw }, { cwd: this.projectDir, folders: this.folders, sealed: outside.sealed, readAnywhere: true }, new Set());
      if (verdict.action === "allow" && verdict.path !== undefined) return verdict.path;
      throw new FileError(`${raw} is in a place that holds secrets, or is one of Pi Desk's own files, so the reader will not open it.`);
    }
    throw new FileError(`${raw} is outside the project folder, so the reader will not open it. Turn on "Read anywhere on this Mac" (click the project's name under the message box) to read files elsewhere.`);
  }

  /** Preview images obey the same path policy as text; active formats (SVG) are refused. */
  readImage(raw: string): Buffer {
    const path = this.resolve(raw);
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new FileError("Preview image is not a file or exceeds 2 MB.");
    const bytes = readFileSync(path);
    if (bytes.length > MAX_FILE_BYTES || sniffImageType(bytes) === null) throw new FileError("Preview supports PNG, JPEG, GIF and WebP images only.");
    return bytes;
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

  /** A test for the file list: is this file (a full path, or one relative to the project) in a sealed place? Such a file is not listed. */
  sealedTest(): (path: string) => boolean {
    const real = (path: string): string => {
      try {
        return realpathSync(path);
      } catch {
        return path; // not there: it matches by its name alone
      }
    };
    const roots = this.outside().sealed.map(real);
    if (roots.length === 0) return () => false;
    const project = real(this.projectDir);
    return (path) => {
      const full = isAbsolute(path) ? path : join(project, path);
      return roots.some((root) => full === root || full.startsWith(root + sep));
    };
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
