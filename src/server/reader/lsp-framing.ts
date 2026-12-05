/**
 * Framing for the Language Server Protocol.
 *
 * Pi's RPC puts one JSON record per line. LSP instead prefixes each JSON
 * message with HTTP-style headers, of which only one matters:
 *
 *     Content-Length: 52\r\n
 *     \r\n
 *     {"jsonrpc":"2.0","id":1,"method":"initialize",...}
 *
 * The length is in bytes, not characters, so this works on Buffers and only
 * decodes a message once all of its bytes have arrived.
 */

export interface LspFramerOptions {
  onMessage(message: unknown): void;
  /** A message that could not be read. The stream is left usable where possible. */
  onError?(reason: string): void;
  maxMessageBytes?: number;
}

const HEADER_END = Buffer.from("\r\n\r\n");

export function createLspFramer(options: LspFramerOptions): { push(chunk: Buffer): void } {
  const maxBytes = options.maxMessageBytes ?? 64 * 1024 * 1024;
  let buffer: Buffer = Buffer.alloc(0);

  return {
    push(chunk) {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      for (;;) {
        const headerEnd = buffer.indexOf(HEADER_END);
        if (headerEnd === -1) {
          // No complete header yet. Headers are tiny: this much without one is not LSP.
          if (buffer.length > 8192) {
            options.onError?.("no message header found");
            buffer = Buffer.alloc(0);
          }
          return;
        }
        const match = /^content-length:\s*(\d+)\s*$/im.exec(buffer.subarray(0, headerEnd).toString("ascii"));
        const length = match ? Number(match[1]) : NaN;
        if (!Number.isSafeInteger(length) || length > maxBytes) {
          options.onError?.(match ? `message of ${length} bytes exceeds the limit` : "message header has no Content-Length");
          buffer = buffer.subarray(headerEnd + HEADER_END.length); // skip this header and look for the next
          continue;
        }
        const start = headerEnd + HEADER_END.length;
        if (buffer.length < start + length) return; // the body is still arriving
        const body = buffer.subarray(start, start + length);
        buffer = buffer.subarray(start + length);
        let message: unknown;
        try {
          message = JSON.parse(body.toString("utf8"));
        } catch {
          options.onError?.("message body is not JSON");
          continue;
        }
        options.onMessage(message);
      }
    },
  };
}

export function encodeLspMessage(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]);
}
