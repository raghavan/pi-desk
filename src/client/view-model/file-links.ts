/**
 * One way, for the whole window, to open a file in the reader.
 *
 * A file name can show up anywhere: in a reply, in a tool's output, in the
 * context view, in an artifact shown over the page. Those places are drawn by
 * components far apart in the tree, some outside the conversation altogether
 * (an artifact dialog is a sibling of it). So instead of handing a callback
 * down through every one of them, the conversation registers here how to open
 * a file (switch to the conversation, close what lies over it, show the
 * reader) and which files the project has; anything that draws a file name
 * asks here.
 *
 * Java analogy: a small application-scoped service with listeners, looked up
 * instead of injected through every constructor.
 */
import { useSyncExternalStore } from "react";
import type { ReaderTarget } from "../state/reader-reducer.ts";
import type { FileIndex } from "./linkify.ts";

export interface FileLinks {
  index: FileIndex | null;
  /** Shows the target in the reader, from wherever the click was. Does nothing while no conversation is on screen. */
  open: (target: ReaderTarget) => void;
}

let opener: ((target: ReaderTarget) => void) | null = null;
let current: FileLinks = { index: null, open: (target) => opener?.(target) };
const listeners = new Set<() => void>();

/** Called by the conversation: how to open a file, and the project's files. Returns the undo. */
export function registerFileLinks(open: (target: ReaderTarget) => void, index: FileIndex | null): () => void {
  opener = open;
  current = { index, open: current.open };
  for (const listener of listeners) listener();
  return () => {
    if (opener !== open) return; // a newer conversation registered since
    opener = null;
    current = { index: null, open: current.open };
    for (const listener of listeners) listener();
  };
}

export function openInReader(target: ReaderTarget): void {
  opener?.(target);
}

export function useFileLinks(): FileLinks {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => current,
    () => current, // rendered to a string (in tests): the same
  );
}
