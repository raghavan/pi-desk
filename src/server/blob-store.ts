/**
 * Where image bytes live while the server runs: in memory, keyed by their
 * SHA-256. Nothing is written to disk. Pi's session file is the durable copy,
 * and the store fills again from it when a session is loaded.
 *
 * Content addressing gives two things for free. The same screenshot attached
 * twice, or repeated in several of Pi's events, is stored once. And a
 * reference cannot be guessed or forged into pointing at something else: it is
 * the hash of what it names.
 *
 * Java analogy: a `LinkedHashMap` in access order used as an LRU cache, with a
 * byte budget instead of an entry count.
 */
import { createHash } from "node:crypto";
import { externalizeImages, sniffImageType } from "../shared/images.ts";
import type { ImageMime, ImageRef } from "../shared/images.ts";

export interface StoredImage {
  mimeType: ImageMime;
  bytes: Buffer;
}

export const DEFAULT_BLOB_BUDGET = 512 * 1024 * 1024;

export class BlobStore {
  private readonly images = new Map<string, StoredImage>();
  private readonly budget: number;
  private used = 0;

  constructor(budgetBytes: number = DEFAULT_BLOB_BUDGET) {
    this.budget = budgetBytes;
  }

  /** Keep an image and return its reference, or null if the bytes are not a PNG, JPEG, GIF or WebP. */
  put(bytes: Buffer): ImageRef | null {
    const mimeType = sniffImageType(bytes);
    if (mimeType === null) return null;
    const ref = createHash("sha256").update(bytes).digest("hex");
    const existing = this.images.get(ref);
    if (existing) {
      this.touch(ref, existing);
    } else {
      this.images.set(ref, { mimeType, bytes });
      this.used += bytes.length;
      this.evict(ref);
    }
    return { ref, mimeType, bytes: bytes.length };
  }

  get(ref: string): StoredImage | undefined {
    const image = this.images.get(ref);
    if (image) this.touch(ref, image);
    return image;
  }

  /** Move every inline image in a value from Pi into the store, leaving references behind. */
  externalize<T>(value: T): T {
    return externalizeImages(value, (base64) => this.put(Buffer.from(base64, "base64")));
  }

  get size(): number {
    return this.images.size;
  }

  get usedBytes(): number {
    return this.used;
  }

  /** A `Map` iterates in insertion order, so re-inserting marks an entry as the most recently used. */
  private touch(ref: string, image: StoredImage): void {
    this.images.delete(ref);
    this.images.set(ref, image);
  }

  /** Drop the least recently used images until the budget holds. The one just added always stays. */
  private evict(keep: string): void {
    for (const [ref, image] of this.images) {
      if (this.used <= this.budget) return;
      if (ref === keep) continue;
      this.images.delete(ref);
      this.used -= image.bytes.length;
    }
  }
}
