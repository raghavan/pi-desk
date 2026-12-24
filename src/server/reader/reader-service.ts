/**
 * Answers the reader's questions (`shared/queries.ts`): files from the
 * FileService, navigation from CodeIntel. This is the only thing the web
 * server knows about the reader.
 */
import { join } from "node:path";
import type { Answers, CodeLocation, Query, ReferenceHit } from "../../shared/queries.ts";
import { CodeIntel, isNavigable, locateTypeScript } from "./code-intel.ts";
import { listProjectFiles } from "./file-list.ts";
import { FileService } from "./file-service.ts";
import { withoutNetwork } from "./no-network.ts";

/** The questions about files and code. Questions about sessions and models go to the agent host. */
export type ReaderQuery = Exclude<Query, { type: "preview_image" | "receipt" | "sessions" | "models" | "default_model" | "overview" | "artifacts" | "artifact" | "explainer" | "memory_places" | "memory_file" | "archived_threads" | "archived_conversation" }>;

/** A reference list longer than this is cut: nobody reads that many, and each costs a line lookup. */
export const MAX_REFERENCES = 300;

export class ReaderService {
  readonly files: FileService;
  readonly intel: CodeIntel;
  private readonly projectDir: string;
  private folders: readonly string[] = [];
  /** Is the language server barred from the network by the operating system (not just asked nicely)? */
  readonly languageServerOffline: boolean = false;

  constructor(projectDir: string, parts?: { files: FileService; intel: CodeIntel }) {
    this.projectDir = projectDir;
    if (parts) {
      this.files = parts.files;
      this.intel = parts.intel;
      return;
    }
    const typescript = locateTypeScript();
    this.files = new FileService(projectDir, [typescript.libDir]);
    // The language server only ever reads local files, so it is started with no network access.
    const launch = withoutNetwork(typescript.command, ["--lsp", "--stdio"]);
    this.languageServerOffline = launch.networkBlocked;
    this.intel = new CodeIntel({ projectDir, command: launch.command, args: launch.args });
  }

  /** The folders added to the conversation: their files are listed and may be opened. */
  setFolders(folders: readonly string[]): void {
    this.folders = [...folders];
    this.files.setFolders(folders);
  }

  /** The project's files by relative path, then each added folder's by full path. */
  private async listFiles(): Promise<string[]> {
    const lists = await Promise.all([listProjectFiles(this.projectDir), ...this.folders.map(async (folder) => (await listProjectFiles(folder)).map((file) => join(folder, file)))]);
    // A file in a sealed place cannot be opened, so it is not offered by name either.
    const sealed = this.files.sealedTest();
    return lists.flat().filter((file) => !sealed(file));
  }

  async answer<Q extends ReaderQuery>(query: Q): Promise<Answers[Q["type"]]>;
  async answer(query: ReaderQuery): Promise<Answers[ReaderQuery["type"]]> {
    if (query.type === "files") return this.listFiles();
    const file = this.files.read(query.path);
    switch (query.type) {
      case "file":
        return { path: file.path, displayPath: file.displayPath, text: file.text, navigable: isNavigable(file.path) };
      case "outline":
        return this.intel.outline(file.path, file.text);
      case "definition":
        return this.intel.definition(file.path, file.text, query);
      case "hover":
        return this.intel.hover(file.path, file.text, query);
      case "references":
        return this.withPreviews(await this.intel.references(file.path, file.text, query));
    }
  }

  readImage(path: string): Buffer {
    return this.files.readImage(path);
  }

  stop(): Promise<void> {
    return this.intel.stop();
  }

  /** Add the text of each referenced line, reading every file once. */
  private withPreviews(locations: CodeLocation[]): ReferenceHit[] {
    const lines = new Map<string, string[] | null>();
    const hits: ReferenceHit[] = [];
    for (const location of locations.slice(0, MAX_REFERENCES)) {
      let fileLines = lines.get(location.path);
      if (fileLines === undefined) {
        try {
          fileLines = this.files.read(location.path).text.split("\n");
        } catch {
          fileLines = null; // outside what the reader may open, or gone: list it without a preview
        }
        lines.set(location.path, fileLines);
      }
      hits.push({ ...location, displayPath: this.files.display(location.path), preview: (fileLines?.[location.line - 1] ?? "").trim().slice(0, 200) });
    }
    return hits;
  }
}
