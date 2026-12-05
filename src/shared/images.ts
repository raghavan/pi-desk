/**
 * Images attached to a prompt.
 *
 * An image is megabytes of base64; the conversation state is replicated to the
 * page in full on every connect. So image bytes never travel inside the state
 * or over the WebSocket. The server keeps them in a blob store and everything
 * else carries an `ImageRef`: the content hash, the type and the size. The page
 * shows one with a plain `<img src="/blob/<ref>">`.
 *
 * Java analogy: a row that holds a BLOB id rather than the BLOB. The aggregate
 * stays small and cheap to copy; the bytes are fetched only where they are drawn.
 */

export const IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
export type ImageMime = (typeof IMAGE_MIME_TYPES)[number];

/** File extensions offered by the file picker. */
export const IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "gif", "webp"] as const;

/** Largest file accepted. Pi itself scales an image down before it reaches the model. */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_IMAGES_PER_PROMPT = 8;

/** What stands in for an image everywhere except the blob store. */
export interface ImageRef {
  /** SHA-256 of the bytes, in hex. Also the last part of the image's URL. */
  ref: string;
  mimeType: ImageMime;
  bytes: number;
}

export const isImageMime = (value: unknown): value is ImageMime => (IMAGE_MIME_TYPES as readonly unknown[]).includes(value);
export const isBlobId = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
export const blobPath = (ref: string): string => `/blob/${ref}`;

const startsWith = (bytes: Uint8Array, signature: readonly number[], at = 0): boolean =>
  bytes.length >= at + signature.length && signature.every((value, i) => bytes[at + i] === value);

/**
 * The image type, read from the first bytes of the data itself. A file name or
 * a declared type is a claim; this is the evidence. Returns null for anything
 * that is not one of the four types we accept (including SVG, which is markup).
 */
export function sniffImageType(bytes: Uint8Array): ImageMime | null {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38]) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return "image/gif";
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  return null;
}

/** An image part of a message, after the server has replaced its data with a reference. */
export function parseImageRef(part: unknown): ImageRef | null {
  if (typeof part !== "object" || part === null) return null;
  const p = part as Record<string, unknown>;
  if (p["type"] !== "image" || !isBlobId(p["ref"]) || !isImageMime(p["mimeType"]) || typeof p["bytes"] !== "number") return null;
  return { ref: p["ref"], mimeType: p["mimeType"], bytes: p["bytes"] };
}

const MAX_DEPTH = 16;

/**
 * Replace every inline image (`{ type: "image", data, mimeType }`, the shape Pi
 * uses in messages and tool results) with whatever `store` returns for it: a
 * reference, or null when the data is not an image we keep, in which case the
 * part stays but without its data.
 *
 * Copies only the objects on the path to a replaced image and returns the
 * input itself when there is nothing to replace, so running it on every event
 * costs a walk and no allocation.
 */
export function externalizeImages<T>(value: T, store: (base64: string, declaredType: string) => ImageRef | null): T {
  return walk(value, store, 0) as T;
}

function walk(value: unknown, store: (base64: string, declaredType: string) => ImageRef | null, depth: number): unknown {
  if (typeof value !== "object" || value === null || depth > MAX_DEPTH) return value;
  if (Array.isArray(value)) {
    let copy: unknown[] | null = null;
    for (let i = 0; i < value.length; i++) {
      const next = walk(value[i], store, depth + 1);
      if (next !== value[i]) (copy ??= value.slice())[i] = next;
    }
    return copy ?? value;
  }
  const record = value as Record<string, unknown>;
  if (record["type"] === "image" && typeof record["data"] === "string") {
    const declared = typeof record["mimeType"] === "string" ? record["mimeType"] : "";
    const ref = store(record["data"], declared);
    return ref ? { type: "image", ...ref } : { type: "image", mimeType: declared, omitted: true };
  }
  let copy: Record<string, unknown> | null = null;
  for (const key of Object.keys(record)) {
    const next = walk(record[key], store, depth + 1);
    if (next !== record[key]) (copy ??= { ...record })[key] = next;
  }
  return copy ?? value;
}

/** "1.4 MB", "320 KB": for the attachment chips. */
export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}
