/**
 * Images attached to a prompt: the rules, the store, the two HTTP routes, the
 * path through the agent host and the reducer, and the Mac app's dialog.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { imageDialogOptions } from "../src/app/image-picker.ts";
import { attachReducer, chooseUploads, isUploading, looksAcceptable, noAttachments, readyImages } from "../src/client/view-model/attachments.ts";
import type { AttachState } from "../src/client/view-model/attachments.ts";
import { AgentHost, HostError } from "../src/server/agent-host.ts";
import { BlobStore } from "../src/server/blob-store.ts";
import { startWebServer } from "../src/server/web-server.ts";
import type { RunningWebServer } from "../src/server/web-server.ts";
import { MAX_IMAGES_PER_PROMPT, MAX_IMAGE_BYTES, blobPath, externalizeImages, formatBytes, isBlobId, parseImageRef, sniffImageType } from "../src/shared/images.ts";
import type { ImageRef } from "../src/shared/images.ts";
import { parseClientMsg } from "../src/shared/protocol.ts";
import { appReducer } from "../src/shared/state/app-reducer.ts";
import { initialAppState } from "../src/shared/state/app-state.ts";
import { ev } from "./helpers/events.ts";
import { fakeSpawner, until } from "./helpers/fake-child.ts";
import type { Command, FakeChild } from "./helpers/fake-child.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPj/HwADAgH/p1cS1wAAAABJRU5ErkJggg==", "base64");
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
const GIF = Buffer.from("GIF89a\x01\x00\x01\x00", "latin1");
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x1a, 0, 0, 0]), Buffer.from("WEBPVP8 ")]);
const SVG = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`);
const REF_A = "a".repeat(64);
const REF_B = "b".repeat(64);

/** A PNG of a given size: the signature, then filler. Enough for everything that only reads the first bytes. */
const pngOfSize = (bytes: number, fill = 0) => Buffer.concat([PNG.subarray(0, 8), Buffer.alloc(bytes - 8, fill)]);

describe("recognising an image from its bytes", () => {
  it("knows the four types we accept by their first bytes", () => {
    expect(sniffImageType(PNG)).toBe("image/png");
    expect(sniffImageType(JPEG)).toBe("image/jpeg");
    expect(sniffImageType(GIF)).toBe("image/gif");
    expect(sniffImageType(Buffer.from("GIF87a"))).toBe("image/gif");
    expect(sniffImageType(WEBP)).toBe("image/webp");
  });

  it("refuses everything else, including SVG (which is markup) and look-alikes", () => {
    expect(sniffImageType(SVG)).toBeNull();
    expect(sniffImageType(Buffer.from("hello"))).toBeNull();
    expect(sniffImageType(Buffer.alloc(0))).toBeNull();
    expect(sniffImageType(PNG.subarray(0, 7))).toBeNull(); // a cut-off signature
    expect(sniffImageType(Buffer.from("GIF88a"))).toBeNull();
    expect(sniffImageType(Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WAVE")]))).toBeNull(); // a sound file in the same container
  });

  it("accepts only a full SHA-256 in lower-case hex as a reference", () => {
    expect(isBlobId(REF_A)).toBe(true);
    expect(isBlobId("A".repeat(64))).toBe(false);
    expect(isBlobId("a".repeat(63))).toBe(false);
    expect(isBlobId(`${"a".repeat(60)}/../x`)).toBe(false);
    expect(isBlobId(42)).toBe(false);
    expect(blobPath(REF_A)).toBe(`/blob/${REF_A}`);
  });

  it("formats sizes for people", () => {
    expect(formatBytes(900)).toBe("900 B");
    expect(formatBytes(320 * 1024)).toBe("320 KB");
    expect(formatBytes(1.44 * 1024 * 1024)).toBe("1.4 MB");
  });
});

describe("moving image data out of what Pi sends", () => {
  const keep = (seen: string[]) => (base64: string): ImageRef | null => {
    seen.push(base64);
    return base64 === "BAD" ? null : { ref: REF_A, mimeType: "image/png", bytes: 3 };
  };

  it("replaces an inline image, however deep, with its reference", () => {
    const seen: string[] = [];
    const event = { type: "message_start", message: { role: "user", content: [{ type: "text", text: "look" }, { type: "image", data: "AAAA", mimeType: "image/png" }] } };
    const out = externalizeImages(event, keep(seen));
    expect(seen).toEqual(["AAAA"]);
    expect(out.message.content[1]).toEqual({ type: "image", ref: REF_A, mimeType: "image/png", bytes: 3 });
    expect(JSON.stringify(out)).not.toContain("AAAA");
  });

  it("leaves the input untouched and shares everything that did not change", () => {
    const untouched = { role: "assistant", content: [{ type: "text", text: "hi" }] };
    const event = { messages: [untouched, { role: "user", content: [{ type: "image", data: "AAAA", mimeType: "image/png" }] }] };
    const out = externalizeImages(event, keep([]));
    expect(event.messages[1]!.content[0]).toEqual({ type: "image", data: "AAAA", mimeType: "image/png" });
    expect(out.messages[0]).toBe(untouched);
  });

  it("returns the very same object when there is no image, so it is free to run on every event", () => {
    const event = { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "x" }, list: [1, "two", null] };
    expect(externalizeImages(event, keep([]))).toBe(event);
  });

  it("keeps the part but drops the data when the bytes are not an image we keep", () => {
    const out = externalizeImages({ content: [{ type: "image", data: "BAD", mimeType: "image/tiff" }] }, keep([]));
    expect(out.content[0]).toEqual({ type: "image", mimeType: "image/tiff", omitted: true });
  });

  it("reads a reference back, and nothing that only resembles one", () => {
    expect(parseImageRef({ type: "image", ref: REF_A, mimeType: "image/png", bytes: 3 })).toEqual({ ref: REF_A, mimeType: "image/png", bytes: 3 });
    expect(parseImageRef({ type: "image", data: "AAAA", mimeType: "image/png" })).toBeNull();
    expect(parseImageRef({ type: "image", ref: REF_A, mimeType: "image/svg+xml", bytes: 3 })).toBeNull();
    expect(parseImageRef({ type: "image", ref: "../etc/passwd", mimeType: "image/png", bytes: 3 })).toBeNull();
    expect(parseImageRef({ type: "text", text: "x" })).toBeNull();
    expect(parseImageRef(null)).toBeNull();
  });
});

describe("the blob store", () => {
  it("names an image by the hash of its bytes and stores the same bytes once", () => {
    const store = new BlobStore();
    const first = store.put(PNG);
    const again = store.put(Buffer.from(PNG));
    expect(first).toEqual({ ref: expect.stringMatching(/^[0-9a-f]{64}$/), mimeType: "image/png", bytes: PNG.length });
    expect(again).toEqual(first);
    expect(store.size).toBe(1);
    expect(store.usedBytes).toBe(PNG.length);
    expect(store.get(first!.ref)?.bytes.equals(PNG)).toBe(true);
  });

  it("takes nothing that is not one of the four image types", () => {
    const store = new BlobStore();
    expect(store.put(SVG)).toBeNull();
    expect(store.put(Buffer.from("#!/bin/sh\nrm -rf /"))).toBeNull();
    expect(store.size).toBe(0);
  });

  it("drops the least recently used image when the budget is exceeded, never the one just added", () => {
    const store = new BlobStore(250);
    const a = store.put(pngOfSize(100, 1))!;
    const b = store.put(pngOfSize(100, 2))!;
    store.get(a.ref); // a was used after b
    const c = store.put(pngOfSize(100, 3))!;
    expect(store.get(b.ref)).toBeUndefined();
    expect(store.get(a.ref)).toBeDefined();
    expect(store.get(c.ref)).toBeDefined();
    expect(store.usedBytes).toBe(200);

    const huge = store.put(pngOfSize(400, 4))!; // larger than the whole budget: it still stays, alone
    expect(store.get(huge.ref)).toBeDefined();
    expect(store.size).toBe(1);
  });

  it("moves Pi's inline images in and leaves references", () => {
    const store = new BlobStore();
    const out = store.externalize({ content: [{ type: "image", data: PNG.toString("base64"), mimeType: "image/png" }] });
    const ref = parseImageRef(out.content[0]);
    expect(ref).not.toBeNull();
    expect(store.get(ref!.ref)?.bytes.equals(PNG)).toBe(true);
  });
});

describe("a prompt with images, as the page sends it", () => {
  const prompt = (extra: Record<string, unknown>) => parseClientMsg(JSON.stringify({ kind: "prompt", reqId: "r1", ...extra }));

  it("carries references, never image data", () => {
    expect(prompt({ text: "what is this?", images: [REF_A, REF_B] })).toEqual({ kind: "prompt", reqId: "r1", text: "what is this?", images: [REF_A, REF_B] });
    expect(prompt({ text: "plain" })).toEqual({ kind: "prompt", reqId: "r1", text: "plain" });
  });

  it("may have no text when it has an image, but not neither", () => {
    expect(prompt({ text: "", images: [REF_A] })).toEqual({ kind: "prompt", reqId: "r1", text: "", images: [REF_A] });
    expect(prompt({ text: "   ", images: [] })).toBeNull();
    expect(prompt({ text: "" })).toBeNull();
  });

  it("is refused with too many images, a repeated one, or anything that is not a reference", () => {
    const many = Array.from({ length: MAX_IMAGES_PER_PROMPT + 1 }, (_, i) => i.toString(16).padStart(64, "0"));
    expect(prompt({ text: "x", images: many })).toBeNull();
    expect(prompt({ text: "x", images: many.slice(0, MAX_IMAGES_PER_PROMPT) })).not.toBeNull();
    expect(prompt({ text: "x", images: [REF_A, REF_A] })).toBeNull();
    expect(prompt({ text: "x", images: ["/etc/passwd"] })).toBeNull();
    expect(prompt({ text: "x", images: [PNG.toString("base64")] })).toBeNull();
    expect(prompt({ text: "x", images: REF_A })).toBeNull();
    expect(prompt({ text: "x", images: [{ ref: REF_A }] })).toBeNull();
  });
});

describe("a user message with images, in the state", () => {
  const start = (content: unknown) => appReducer(initialAppState({ cwd: "/p" }), { type: "pi_event", event: ev({ type: "message_start", message: { role: "user", content, timestamp: 1 } }) });

  it("keeps the references beside the text, and the text free of placeholders", () => {
    const state = start([{ type: "text", text: "what is this?" }, { type: "image", ref: REF_A, mimeType: "image/png", bytes: 10 }, { type: "image", ref: REF_B, mimeType: "image/jpeg", bytes: 20 }]);
    expect(state.timeline.at(-1)).toMatchObject({
      kind: "user",
      text: "what is this?",
      images: [
        { ref: REF_A, mimeType: "image/png", bytes: 10 },
        { ref: REF_B, mimeType: "image/jpeg", bytes: 20 },
      ],
    });
  });

  it("names an image it has no reference for, and adds no `images` to a plain message", () => {
    expect(start([{ type: "text", text: "see " }, { type: "image", mimeType: "image/tiff", omitted: true }]).timeline.at(-1)).toEqual({ kind: "user", id: expect.any(String), ts: 1, text: "see [image]" });
    expect(start("hello").timeline.at(-1)).not.toHaveProperty("images");
  });

  it("restores them from a stored session", () => {
    const state = appReducer(initialAppState({ cwd: "/p" }), {
      type: "history_loaded",
      isStreaming: false,
      messages: [{ role: "user", content: [{ type: "image", ref: REF_A, mimeType: "image/png", bytes: 10 }], timestamp: 1 }] as never,
    });
    expect(state.timeline[0]).toMatchObject({ kind: "user", text: "", images: [{ ref: REF_A }] });
  });
});

describe("the images waiting in the prompt box", () => {
  const file = (name: string, type: string, size = 1000) => ({ name, type, size });
  const image = (ref: string): ImageRef => ({ ref, mimeType: "image/png", bytes: 5 });
  const run = (...actions: Parameters<typeof attachReducer>[1][]): AttachState => actions.reduce(attachReducer, noAttachments);

  it("goes by the type the browser reports, or by the name when it reports none", () => {
    expect(looksAcceptable(file("a.png", "image/png"))).toBe(true);
    expect(looksAcceptable(file("photo.JPG", ""))).toBe(true);
    expect(looksAcceptable(file("notes.png", "text/plain"))).toBe(false);
    expect(looksAcceptable(file("drawing.svg", "image/svg+xml"))).toBe(false);
    expect(looksAcceptable(file("scan.heic", ""))).toBe(false);
    expect(looksAcceptable(file("archive", ""))).toBe(false);
  });

  it("uploads what fits and says in one line why the rest was left out", () => {
    const offered = [file("a.png", "image/png"), file("b.pdf", "application/pdf"), file("c.png", "image/png", MAX_IMAGE_BYTES + 1), file("d.webp", "image/webp")];
    const { accepted, notice } = chooseUploads(offered, 0);
    expect(accepted.map((f) => f.name)).toEqual(["a.png", "d.webp"]);
    expect(notice).toBe("b.pdf is not a PNG, JPEG, GIF or WebP image. c.png is larger than 20.0 MB.");
    expect(chooseUploads([file("a.png", "image/png")], 0)).toEqual({ accepted: [file("a.png", "image/png")], notice: null });
  });

  it("stops at the most a message can carry, counting what is already attached", () => {
    const ten = Array.from({ length: 10 }, (_, i) => file(`${i}.png`, "image/png"));
    const { accepted, notice } = chooseUploads(ten, MAX_IMAGES_PER_PROMPT - 3);
    expect(accepted).toHaveLength(3);
    expect(notice).toBe(`A message takes at most ${MAX_IMAGES_PER_PROMPT} images.`);
    expect(chooseUploads(ten, MAX_IMAGES_PER_PROMPT).accepted).toEqual([]);
  });

  it("follows an upload from started to ready, and holds the send while one is under way", () => {
    const uploading = run({ type: "started", id: 1, name: "a.png" });
    expect(isUploading(uploading)).toBe(true);
    expect(readyImages(uploading)).toEqual([]);
    const ready = attachReducer(uploading, { type: "uploaded", id: 1, image: image(REF_A) });
    expect(isUploading(ready)).toBe(false);
    expect(readyImages(ready)).toEqual([image(REF_A)]);
  });

  it("keeps a failed upload visible with its reason, and never sends it", () => {
    const state = run({ type: "started", id: 1, name: "a.png" }, { type: "failed", id: 1, error: "Not a PNG, JPEG, GIF or WebP image." });
    expect(state.items).toEqual([{ id: 1, name: "a.png", status: "failed", error: "Not a PNG, JPEG, GIF or WebP image." }]);
    expect(readyImages(state)).toEqual([]);
    expect(isUploading(state)).toBe(false);
  });

  it("treats the same picture attached twice as one", () => {
    const state = run({ type: "started", id: 1, name: "a.png" }, { type: "started", id: 2, name: "pasted image" }, { type: "uploaded", id: 1, image: image(REF_A) }, { type: "uploaded", id: 2, image: image(REF_A) });
    expect(state.items.map((item) => item.id)).toEqual([1]);
  });

  it("ignores an upload that finishes after its chip was removed, and clears everything on send", () => {
    const removed = run({ type: "started", id: 1, name: "a.png" }, { type: "removed", id: 1 }, { type: "uploaded", id: 1, image: image(REF_A) });
    expect(removed.items).toEqual([]);
    const cleared = run({ type: "started", id: 1, name: "a.png" }, { type: "notice", text: "x" }, { type: "cleared" });
    expect(cleared).toEqual(noAttachments);
  });
});

describe("the agent host and images", () => {
  function host(configure: (child: FakeChild) => void) {
    const spawner = fakeSpawner((child) => {
      child.onCommand = (c: Command) => {
        if (c.type === "get_state") {
          child.announceGate();
          child.ok(c, { sessionId: "s1", thinkingLevel: "off", isStreaming: false, model: { id: "m", name: "M", provider: "p", contextWindow: 1000, input: ["text", "image"] } });
        } else if (c.type === "get_messages") child.ok(c, { messages: [] });
        else child.ok(c);
      };
      configure(child);
    });
    const agent = new AgentHost({ projectDir: "/project", spawn: spawner.spawn, launch: () => ({ command: "pi", args: [], env: {} }), shutdownGraceMs: 20, startupTimeoutMs: 200, gateTimeoutMs: 100 });
    return { agent, ...spawner };
  }

  it("turns references back into image data for Pi, in the documented shape", async () => {
    const { agent, children } = host(() => {});
    await agent.start();
    const ref = agent.blobs.put(PNG)!;
    await agent.prompt("what is this?", [ref.ref]);
    expect(children[0]!.received.at(-1)).toMatchObject({ type: "prompt", message: "what is this?", images: [{ type: "image", data: PNG.toString("base64"), mimeType: "image/png" }] });
    await agent.prompt("no picture");
    expect(children[0]!.received.at(-1)).not.toHaveProperty("images");
    await agent.stop();
  });

  it("refuses a prompt that names an image it does not have, and sends Pi nothing", async () => {
    const { agent, children } = host(() => {});
    await agent.start();
    await expect(agent.prompt("x", [REF_A])).rejects.toThrow(HostError);
    expect(children[0]!.received.some((command) => command.type === "prompt")).toBe(false);
    await agent.stop();
  });

  it("keeps image bytes out of the state and out of what is sent to the page", async () => {
    const { agent, children } = host(() => {});
    await agent.start();
    const sent: string[] = [];
    agent.subscribe((msg) => sent.push(JSON.stringify(msg)));
    const data = PNG.toString("base64");
    children[0]!.emitRecord({ type: "message_start", message: { role: "user", content: [{ type: "text", text: "look" }, { type: "image", data, mimeType: "image/png" }], timestamp: 5 } });
    await until(() => agent.getState().timeline.length === 1);

    const item = agent.getState().timeline[0]!;
    expect(item).toMatchObject({ kind: "user", text: "look", images: [{ mimeType: "image/png", bytes: PNG.length }] });
    const ref = (item as { images: ImageRef[] }).images[0]!.ref;
    expect(agent.blobs.get(ref)?.bytes.equals(PNG)).toBe(true);
    expect(sent.join("")).not.toContain(data);
    expect(JSON.stringify(agent.snapshot())).not.toContain(data);
    await agent.stop();
  });

  it("does the same for a stored session's history, and reports whether the model takes images", async () => {
    const data = PNG.toString("base64");
    const { agent } = host((child) => {
      const base = child.onCommand!;
      child.onCommand = (c: Command) => {
        if (c.type === "get_messages") child.ok(c, { messages: [{ role: "user", content: [{ type: "image", data, mimeType: "image/png" }], timestamp: 5 }] });
        else base(c);
      };
    });
    await agent.start();
    expect(agent.getState().timeline[0]).toMatchObject({ kind: "user", images: [{ bytes: PNG.length }] });
    expect(JSON.stringify(agent.snapshot())).not.toContain(data);
    expect(agent.getState().session?.model?.imageInput).toBe(true);
    await agent.stop();
  });
});

describe("the upload and image routes", () => {
  const TOKEN = "test-token-123";
  let running: RunningWebServer | null = null;
  afterEach(async () => {
    await running?.close();
    running = null;
  });

  async function boot() {
    const clientDir = mkdtempSync(join(tmpdir(), "pi-desk-client-"));
    writeFileSync(join(clientDir, "index.html"), "<!doctype html><title>Pi Desk</title>");
    const spawner = fakeSpawner((child) => {
      child.onCommand = (c) => {
        if (c.type === "get_state") {
          child.announceGate();
          child.ok(c, { sessionId: "s1", thinkingLevel: "off", isStreaming: false });
        } else if (c.type === "get_messages") child.ok(c, { messages: [] });
        else child.ok(c);
      };
    });
    const agent = new AgentHost({ projectDir: "/project", spawn: spawner.spawn, launch: () => ({ command: "pi", args: [], env: {} }), shutdownGraceMs: 20 });
    await agent.start();
    running = await startWebServer({ port: 0, agent, clientDir, dev: false, token: TOKEN });
    const origin = `http://127.0.0.1:${running.port}`;
    const cookie = `pidesk_${running.port}=${running.session}`;
    const upload = (body: Buffer, headers: Record<string, string> = { Cookie: cookie, Origin: origin }) => fetch(`${origin}/upload`, { method: "POST", body: new Uint8Array(body), headers });
    return { agent, origin, cookie, upload };
  }

  it("takes an image and answers with its reference; the image can then be fetched", async () => {
    const { agent, origin, cookie, upload } = await boot();
    const res = await upload(PNG);
    expect(res.status).toBe(200);
    const ref = (await res.json()) as ImageRef;
    expect(ref).toEqual({ ref: expect.stringMatching(/^[0-9a-f]{64}$/), mimeType: "image/png", bytes: PNG.length });
    expect(agent.blobs.get(ref.ref)).toBeDefined();

    const got = await fetch(`${origin}/blob/${ref.ref}`, { headers: { Cookie: cookie } });
    expect(got.status).toBe(200);
    expect(got.headers.get("content-type")).toBe("image/png");
    expect(got.headers.get("x-content-type-options")).toBe("nosniff");
    expect(got.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(got.headers.get("cache-control")).toContain("immutable");
    expect(Buffer.from(await got.arrayBuffer()).equals(PNG)).toBe(true);
  });

  it("decides the type from the bytes, whatever the request claims", async () => {
    const { cookie, origin, upload } = await boot();
    const res = await upload(JPEG, { Cookie: cookie, Origin: origin, "Content-Type": "image/png" });
    expect(((await res.json()) as ImageRef).mimeType).toBe("image/jpeg");
    const svg = await upload(SVG, { Cookie: cookie, Origin: origin, "Content-Type": "image/png" });
    expect(svg.status).toBe(415);
    expect(await svg.text()).toContain("Not a PNG, JPEG, GIF or WebP image.");
  });

  it("refuses an upload without the session cookie", async () => {
    const { agent, origin, upload } = await boot();
    expect((await upload(PNG, { Origin: origin })).status).toBe(401);
    expect((await upload(PNG, { Origin: origin, Cookie: "pidesk_1=wrong" })).status).toBe(401);
    expect(agent.blobs.size).toBe(0);
  });

  it("refuses an upload from another site's page, even with the cookie", async () => {
    const { agent, cookie, upload } = await boot();
    expect((await upload(PNG, { Cookie: cookie, Origin: "https://evil.example" })).status).toBe(403);
    expect((await upload(PNG, { Cookie: cookie })).status).toBe(403); // no Origin at all
    expect(agent.blobs.size).toBe(0);
  });

  it("refuses an empty upload and one over the size limit", async () => {
    const { agent, upload } = await boot();
    expect((await upload(Buffer.alloc(0))).status).toBe(400);
    const tooBig = await upload(pngOfSize(MAX_IMAGE_BYTES + 1)).then((r) => r.status, () => "connection closed");
    expect([413, "connection closed"]).toContain(tooBig);
    expect(agent.blobs.size).toBe(0);
  });

  it("accepts POST nowhere else", async () => {
    const { origin, cookie } = await boot();
    const res = await fetch(`${origin}/`, { method: "POST", body: "x", headers: { Cookie: cookie, Origin: origin } });
    expect(res.status).toBe(405);
  });

  it("serves an image only to the session, and only by a real reference", async () => {
    const { agent, origin, cookie } = await boot();
    const ref = agent.blobs.put(PNG)!;
    expect((await fetch(`${origin}/blob/${ref.ref}`)).status).toBe(401);
    expect((await fetch(`${origin}/blob/${REF_A}`, { headers: { Cookie: cookie } })).status).toBe(404);
    expect((await fetch(`${origin}/blob/..%2Findex.html`, { headers: { Cookie: cookie } })).status).toBe(404);
    expect((await fetch(`${origin}/blob/${ref.ref.toUpperCase()}`, { headers: { Cookie: cookie } })).status).toBe(404);
  });

  it("serves a page the reader previews under the same lock as an .html artifact", async () => {
    const { origin, cookie } = await boot();
    const html = "<!doctype html><h1>Mock</h1><script>document.title = 'ran'</script>";
    const post = (headers: Record<string, string>) => fetch(`${origin}/page`, { method: "POST", body: html, headers });
    expect((await post({ Origin: origin })).status).toBe(401);
    expect((await post({ Cookie: cookie, Origin: "https://evil.example" })).status).toBe(403);

    const res = await post({ Cookie: cookie, Origin: origin });
    expect(res.status).toBe(200);
    const { url } = (await res.json()) as { url: string };
    expect(url).toMatch(/^\/page\/[0-9a-f]{64}$/);
    expect((await fetch(`${origin}${url}`)).status).toBe(401);
    const got = await fetch(`${origin}${url}`, { headers: { Cookie: cookie } });
    expect(got.status).toBe(200);
    expect(got.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const csp = got.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("sandbox allow-scripts");
    expect(csp).not.toContain("allow-same-origin");
    expect(await got.text()).toBe(html);
    expect((await fetch(`${origin}/page/${REF_A}`, { headers: { Cookie: cookie } })).status).toBe(404);
    expect((await fetch(`${origin}/page/..%2Findex.html`, { headers: { Cookie: cookie } })).status).toBe(404);
  });
});

describe("the Mac app's attach dialog", () => {
  it("starts at the Desktop and offers only images", () => {
    const options = imageDialogOptions("/Users/someone/Desktop", true);
    expect(options.defaultPath).toBe("/Users/someone/Desktop");
    expect(options.filters).toEqual([{ name: "Images", extensions: ["png", "jpg", "jpeg", "gif", "webp"] }]);
    expect(options.properties).toEqual(["openFile", "multiSelections"]);
    expect(imageDialogOptions("/d", false).properties).toEqual(["openFile"]);
  });
});
