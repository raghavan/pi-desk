import { describe, expect, it } from "vitest";
import { MAX_PROMPT_CHARS, parseClientMsg, parseServerMsg } from "../src/shared/protocol.ts";

describe("parseClientMsg", () => {
  it("accepts a permission answer with one of the choices", () => {
    for (const choice of ["once", "deny", "each", "folder", "folder-read"]) {
      expect(parseClientMsg(JSON.stringify({ kind: "permission", reqId: "c1", requestId: "d1", choice }))).toEqual({ kind: "permission", reqId: "c1", requestId: "d1", choice });
    }
    // Extra fields cannot ride along to Pi.
    expect(parseClientMsg('{"kind":"permission","reqId":"c1","requestId":"d1","choice":"once","value":"session","cancelled":false}')).toEqual({
      kind: "permission",
      reqId: "c1",
      requestId: "d1",
      choice: "once",
    });
  });

  it("accepts the four intents", () => {
    expect(parseClientMsg('{"kind":"prompt","reqId":"c1","text":"hi"}')).toEqual({ kind: "prompt", reqId: "c1", text: "hi" });
    expect(parseClientMsg('{"kind":"abort","reqId":"c2"}')).toEqual({ kind: "abort", reqId: "c2" });
    expect(parseClientMsg('{"kind":"restart_agent","reqId":"c3"}')).toEqual({ kind: "restart_agent", reqId: "c3" });
    expect(parseClientMsg('{"kind":"resync"}')).toEqual({ kind: "resync" });
  });

  it("accepts the queue's three intents, with the same limits as a prompt", () => {
    expect(parseClientMsg('{"kind":"queue_prompt","reqId":"c1","text":"later"}')).toEqual({ kind: "queue_prompt", reqId: "c1", text: "later" });
    expect(parseClientMsg('{"kind":"unqueue_prompt","reqId":"c2","id":"q1"}')).toEqual({ kind: "unqueue_prompt", reqId: "c2", id: "q1" });
    expect(parseClientMsg('{"kind":"send_queued_now","reqId":"c2","id":"q1"}')).toEqual({ kind: "send_queued_now", reqId: "c2", id: "q1" });
    expect(parseClientMsg('{"kind":"send_queued_now","reqId":"c2"}')).toBeNull();
    expect(parseClientMsg('{"kind":"resume_queue","reqId":"c3"}')).toEqual({ kind: "resume_queue", reqId: "c3" });
    expect(parseClientMsg('{"kind":"queue_prompt","reqId":"c1","text":"  "}')).toBeNull();
    expect(parseClientMsg('{"kind":"unqueue_prompt","reqId":"c2"}')).toBeNull();
  });

  it("drops unknown fields rather than passing them on", () => {
    expect(parseClientMsg('{"kind":"abort","reqId":"c2","type":"bash","command":"rm -rf /"}')).toEqual({ kind: "abort", reqId: "c2" });
  });

  it.each([
    ["not JSON", "nope"],
    ["an array", "[]"],
    ["an unknown kind", '{"kind":"bash","reqId":"c1","command":"ls"}'],
    ["a prompt without text", '{"kind":"prompt","reqId":"c1"}'],
    ["a blank prompt", '{"kind":"prompt","reqId":"c1","text":"   "}'],
    ["a prompt with non-string text", '{"kind":"prompt","reqId":"c1","text":{"a":1}}'],
    ["a missing reqId", '{"kind":"abort"}'],
    ["a permission answer with an unknown choice", '{"kind":"permission","reqId":"c1","requestId":"d1","choice":"always"}'],
    ["a permission answer without a choice", '{"kind":"permission","reqId":"c1","requestId":"d1"}'],
    ["a permission answer without a question id", '{"kind":"permission","reqId":"c1","choice":"once"}'],
    ["a permission answer with a non-string question id", '{"kind":"permission","reqId":"c1","requestId":7,"choice":"once"}'],
    ["an oversized prompt", JSON.stringify({ kind: "prompt", reqId: "c1", text: "x".repeat(MAX_PROMPT_CHARS + 1) })],
  ])("rejects %s", (_name, raw) => {
    expect(parseClientMsg(raw)).toBeNull();
  });
});

describe("parseServerMsg", () => {
  it("accepts well-formed envelopes and rejects the rest", () => {
    expect(parseServerMsg('{"kind":"result","reqId":"c1","ok":true}')).toEqual({ kind: "result", reqId: "c1", ok: true });
    expect(parseServerMsg('{"kind":"action","seq":3,"action":{"type":"pi_unknown","eventType":"x"}}')?.kind).toBe("action");
    expect(parseServerMsg('{"kind":"action","action":{}}')).toBeNull();
    expect(parseServerMsg('{"kind":"snapshot","seq":1}')).toBeNull();
    expect(parseServerMsg("garbage")).toBeNull();
  });
});
