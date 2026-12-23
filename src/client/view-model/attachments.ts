/**
 * The images waiting in the prompt box: which are still uploading, which are
 * ready to send, which failed. Pure, so the rules (how many, how large, what
 * kind, no duplicates) are tested without a browser.
 */
import { IMAGE_EXTENSIONS, MAX_IMAGES_PER_PROMPT, MAX_IMAGE_BYTES, formatBytes, isImageMime } from "../../shared/images.ts";
import type { ImageRef } from "../../shared/images.ts";

export type Attachment =
  | { id: number; name: string; status: "uploading" }
  | { id: number; name: string; status: "ready"; image: ImageRef }
  | { id: number; name: string; status: "failed"; error: string };

export interface AttachState {
  items: Attachment[];
  /** Why some of the last files offered were left out, if any were. */
  notice: string | null;
}

export const noAttachments: AttachState = { items: [], notice: null };

export type AttachAction =
  | { type: "started"; id: number; name: string }
  | { type: "uploaded"; id: number; image: ImageRef }
  | { type: "failed"; id: number; error: string }
  | { type: "removed"; id: number }
  | { type: "notice"; text: string | null }
  | { type: "cleared" };

export function attachReducer(state: AttachState, action: AttachAction): AttachState {
  switch (action.type) {
    case "started":
      return { ...state, items: [...state.items, { id: action.id, name: action.name, status: "uploading" }] };
    case "uploaded": {
      const mine = state.items.find((item) => item.id === action.id);
      if (!mine) return state; // removed while it was uploading
      // The same picture twice (pasted, then also picked) is one attachment.
      const duplicate = state.items.some((item) => item.status === "ready" && item.image.ref === action.image.ref);
      if (duplicate) return { ...state, items: state.items.filter((item) => item.id !== action.id) };
      return { ...state, items: state.items.map((item) => (item.id === action.id ? { id: item.id, name: item.name, status: "ready", image: action.image } : item)) };
    }
    case "failed":
      return { ...state, items: state.items.map((item) => (item.id === action.id ? { id: item.id, name: item.name, status: "failed", error: action.error } : item)) };
    case "removed":
      return { ...state, items: state.items.filter((item) => item.id !== action.id) };
    case "notice":
      return { ...state, notice: action.text };
    case "cleared":
      return noAttachments;
  }
}

export const readyImages = (state: AttachState): ImageRef[] => state.items.flatMap((item) => (item.status === "ready" ? [item.image] : []));
export const isUploading = (state: AttachState): boolean => state.items.some((item) => item.status === "uploading");

/** What is written in a thread's message box and not sent. The window keeps it, so it is there when you come back; not on disk. */
export interface Draft {
  text: string;
  attachments: AttachState;
}
export type Drafts = Map<string, Draft>;

/** Keep what is in the box, or nothing when that is nothing. An upload that is not done ends with the box. */
export function keepDraft(drafts: Drafts, threadId: string, { text, attachments }: Draft): void {
  const items = attachments.items.filter((item) => item.status === "ready");
  if (text.trim() === "" && !attachments.items.some((item) => item.status !== "failed")) drafts.delete(threadId);
  else drafts.set(threadId, { text, attachments: { items, notice: null } });
}

/** The part of a `File` the rules look at. */
export interface OfferedFile {
  name: string;
  /** The type the browser reports; empty when it does not know. */
  type: string;
  size: number;
}

const extensionOf = (name: string): string => name.slice(name.lastIndexOf(".") + 1).toLowerCase();

/** Looks like an image we accept? The server decides for certain from the bytes; this only saves a pointless upload. */
export function looksAcceptable(file: OfferedFile): boolean {
  return file.type !== "" ? isImageMime(file.type) : (IMAGE_EXTENSIONS as readonly string[]).includes(extensionOf(file.name));
}

/**
 * Decide which of the offered files to upload, given how many are already
 * attached, and say in one sentence why the others were left out.
 */
export function chooseUploads<F extends OfferedFile>(offered: readonly F[], attachedNow: number): { accepted: F[]; notice: string | null } {
  const reasons: string[] = [];
  const wrongKind = offered.filter((file) => !looksAcceptable(file));
  const tooLarge = offered.filter((file) => looksAcceptable(file) && file.size > MAX_IMAGE_BYTES);
  const fine = offered.filter((file) => looksAcceptable(file) && file.size <= MAX_IMAGE_BYTES);
  const room = Math.max(0, MAX_IMAGES_PER_PROMPT - attachedNow);
  const accepted = fine.slice(0, room);

  if (wrongKind.length > 0) reasons.push(`${named(wrongKind)} ${wrongKind.length === 1 ? "is" : "are"} not a PNG, JPEG, GIF or WebP image.`);
  if (tooLarge.length > 0) reasons.push(`${named(tooLarge)} ${tooLarge.length === 1 ? "is" : "are"} larger than ${formatBytes(MAX_IMAGE_BYTES)}.`);
  if (fine.length > room) reasons.push(`A message takes at most ${MAX_IMAGES_PER_PROMPT} images.`);
  return { accepted, notice: reasons.length > 0 ? reasons.join(" ") : null };
}

function named(files: readonly OfferedFile[]): string {
  const names = files.map((file) => file.name || "A pasted item");
  return names.length <= 2 ? names.join(" and ") : `${names.length} files`;
}
