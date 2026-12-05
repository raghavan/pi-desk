import { describe, expect, it } from "vitest";
import { createJsonlFramer, serializeJsonLine } from "../src/server/transport/jsonl.ts";

function collect(maxLineChars?: number) {
  const lines: string[] = [];
  const overflows: number[] = [];
  const framer = createJsonlFramer({
    onLine: (line) => lines.push(line),
    onOverflow: (n) => overflows.push(n),
    ...(maxLineChars === undefined ? {} : { maxLineChars }),
  });
  return { lines, overflows, framer };
}

describe("JSONL framer", () => {
  it("splits on LF and keeps a partial line until it is completed", () => {
    const { lines, framer } = collect();
    framer.push('{"a":1}\n{"b"');
    expect(lines).toEqual(['{"a":1}']);
    framer.push(':2}\n');
    expect(lines).toEqual(['{"a":1}', '{"b":2}']);
  });

  it("emits several lines from one chunk", () => {
    const { lines, framer } = collect();
    framer.push("one\ntwo\nthree\n");
    expect(lines).toEqual(["one", "two", "three"]);
  });

  it("accepts CRLF line endings", () => {
    const { lines, framer } = collect();
    framer.push('{"a":1}\r\n');
    expect(lines).toEqual(['{"a":1}']);
  });

  it("does NOT split on U+2028 / U+2029, which are legal inside JSON strings", () => {
    const { lines, framer } = collect();
    const record = { text: "line separator and paragraph separator" };
    framer.push(serializeJsonLine(record));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual(record);
  });

  it("reassembles a multi-byte character split across two chunks", () => {
    const { lines, framer } = collect();
    const bytes = Buffer.from('{"t":"héllo 🌍"}\n', "utf8");
    const cut = bytes.indexOf(0xf0) + 2; // in the middle of the 4-byte emoji
    framer.push(bytes.subarray(0, cut));
    framer.push(bytes.subarray(cut));
    expect(JSON.parse(lines[0]!)).toEqual({ t: "héllo 🌍" });
  });

  it("returns an unterminated tail from end()", () => {
    const { lines, framer } = collect();
    framer.push('{"a":1}\n{"cut');
    expect(framer.end()).toBe('{"cut');
    expect(lines).toEqual(['{"a":1}']);
  });

  it("drops a line that exceeds the size limit and recovers on the next line", () => {
    const { lines, overflows, framer } = collect(10);
    framer.push("x".repeat(25));
    framer.push("yyyy\nok\n");
    expect(lines).toEqual(["ok"]);
    expect(overflows).toEqual([29]);
  });

  it("serializes a record as exactly one LF-terminated line", () => {
    const line = serializeJsonLine({ text: "a\nb c" });
    expect(line.endsWith("\n")).toBe(true);
    expect(line.slice(0, -1)).not.toContain("\n");
  });
});
