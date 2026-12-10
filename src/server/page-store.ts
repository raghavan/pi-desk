/**
 * Pages the reader previews: the text of an `.html` file the browser already
 * read through the reader (and so was allowed to), handed back to the server
 * so it can be framed from an address of this server, with the headers that
 * lock it down (see `serveKbFile` in `web-server.ts`). A page is kept in memory
 * under the hash of its text; the oldest are let go.
 */

import { createHash } from "node:crypto";

/** The reader refuses larger files (`MAX_FILE_BYTES` in `reader/file-service.ts`). */
export const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_PAGES = 16;

export const isPageId = (id: string): boolean => /^[0-9a-f]{64}$/.test(id);

export class PageStore {
  private readonly pages = new Map<string, Buffer>();

  put(bytes: Buffer): string {
    const id = createHash("sha256").update(bytes).digest("hex");
    this.pages.delete(id); // put again: now the newest
    this.pages.set(id, bytes);
    while (this.pages.size > MAX_PAGES) this.pages.delete(this.pages.keys().next().value!);
    return id;
  }

  get(id: string): Buffer | undefined {
    return this.pages.get(id);
  }
}
