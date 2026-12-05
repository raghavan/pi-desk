/**
 * Send one image to our own server and get its reference back.
 *
 * This is a plain HTTP request, not a WebSocket message: the body is the raw
 * bytes (no base64, no JSON around megabytes), and the socket stays small and
 * fast for the conversation itself.
 */
import { parseImageRef } from "../../shared/images.ts";
import type { ImageRef } from "../../shared/images.ts";

export async function uploadImage(file: Blob): Promise<ImageRef> {
  let response: Response;
  try {
    // The server reads the type from the bytes, so the declared type is deliberately generic.
    response = await fetch("/upload", { method: "POST", body: file, headers: { "Content-Type": "application/octet-stream" }, credentials: "same-origin" });
  } catch {
    throw new Error("Could not reach the Pi Desk server.");
  }
  if (!response.ok) throw new Error((await response.text()).trim() || `The upload failed (${response.status}).`);
  const ref = parseImageRef({ type: "image", ...((await response.json()) as object) });
  if (!ref) throw new Error("The server's reply to the upload made no sense.");
  return ref;
}
