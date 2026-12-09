/**
 * Strict JSONL framing for Pi's stdout.
 *
 * Pi's protocol says: one JSON object per record, terminated by LF, and the
 * reader must split ONLY on LF. Node's `readline` is unsuitable because it also
 * splits on U+2028 / U+2029, which are legal inside JSON strings.
 *
 * This module is pure (no I/O): feed it chunks, it calls you back per line.
 * Java analogy: a Netty `LineBasedFrameDecoder` — bytes in, frames out.
 */
import { StringDecoder } from "node:string_decoder";

export interface JsonlFramerOptions {
  /** Called once per complete line, without the trailing LF / CRLF. */
  onLine: (line: string) => void;
  /** Called when a line grows past `maxLineBytes`; the oversized line is dropped. */
  onOverflow?: (droppedChars: number) => void;
  /** Upper bound for one record. Protects the server from unbounded buffering. */
  maxLineChars?: number;
}

export interface JsonlFramer {
  push(chunk: Buffer | string): void;
  /** Call at end of stream. Returns any unterminated trailing text ("" if none). */
  end(): string;
}

export const DEFAULT_MAX_LINE_CHARS = 64 * 1024 * 1024;

export function createJsonlFramer(options: JsonlFramerOptions): JsonlFramer {
  const maxLineChars = options.maxLineChars ?? DEFAULT_MAX_LINE_CHARS;
  // StringDecoder keeps multi-byte UTF-8 sequences intact across chunk boundaries.
  const decoder = new StringDecoder("utf8");
  // The line so far, as the pieces it arrived in. They are joined once, when the line ends: a long line (a whole
  // history with its images is one record) comes in thousands of chunks, and searching or copying what is
  // already held for every chunk would make the work grow with the square of the line's length.
  let parts: string[] = [];
  let held = 0;
  /** True while we are discarding the remainder of an oversized line. */
  let skipping = false;
  let skipped = 0;

  function consume(text: string): void {
    // Only the text that just arrived is searched: what is held has no line end in it.
    let start = 0;
    let newline = text.indexOf("\n");
    while (newline !== -1) {
      const tail = text.slice(start, newline);
      if (skipping) {
        options.onOverflow?.(skipped + tail.length);
        skipping = false;
        skipped = 0;
      } else {
        const raw = parts.length === 0 ? tail : parts.join("") + tail;
        parts = [];
        held = 0;
        options.onLine(raw.endsWith("\r") ? raw.slice(0, -1) : raw);
      }
      start = newline + 1;
      newline = text.indexOf("\n", start);
    }
    const rest = start === 0 ? text : text.slice(start);
    if (skipping) {
      skipped += rest.length;
      return;
    }
    if (rest.length > 0) {
      parts.push(rest);
      held += rest.length;
    }
    if (held > maxLineChars) {
      skipping = true;
      skipped = held;
      parts = [];
      held = 0;
    }
  }

  return {
    push(chunk) {
      consume(typeof chunk === "string" ? chunk : decoder.write(chunk));
    },
    end() {
      consume(decoder.end());
      const rest = parts.join("");
      parts = [];
      held = 0;
      if (skipping) {
        options.onOverflow?.(skipped);
        skipping = false;
        skipped = 0;
        return "";
      }
      return rest;
    },
  };
}

/** Serialize one protocol record. JSON.stringify never emits a raw LF. */
export function serializeJsonLine(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}
