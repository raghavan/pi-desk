import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { previewLink } from "../src/client/view/MarkdownPreview.tsx";
import { FileService } from "../src/server/reader/file-service.ts";
import { parseQuery } from "../src/shared/queries.ts";

describe("Markdown preview", () => {
  it("resolves file links relative to the document and preserves anchors", () => {
    expect(previewLink("assets/icon.png", "/repo/README.md")).toEqual({ kind: "file", value: "/repo/assets/icon.png" });
    expect(previewLink("../other/a%20b.md", "/repo/docs/a.md")).toEqual({ kind: "file", value: "/repo/other/a b.md" });
    expect(previewLink("#setup", "/repo/README.md")).toEqual({ kind: "anchor", value: "setup" });
    expect(previewLink("https://pi.dev", "/repo/README.md")?.kind).toBe("external");
  });
  it("rejects active and ambiguous URL schemes", () => {
    for (const url of ["javascript:alert(1)", "data:text/html,test", "file:///etc/passwd", "//evil.test/x", "java\nscript:alert(1)", "\\evil.test"]) {
      expect(previewLink(url, "/repo/README.md")).toBeNull();
    }
  });
  it("validates image queries", () => {
    expect(parseQuery({ type: "preview_image", path: "/repo/a.png" })).toEqual({ type: "preview_image", path: "/repo/a.png" });
    expect(parseQuery({ type: "preview_image", path: "" })).toBeNull();
  });
  it("reads only permitted raster images, with a size limit and symlink checks", () => {
    const root = mkdtempSync(join(tmpdir(), "preview-"));
    const outside = mkdtempSync(join(tmpdir(), "preview-outside-"));
    try {
      const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
      writeFileSync(join(root, "icon.png"), png);
      writeFileSync(join(outside, "secret.png"), png);
      writeFileSync(join(root, "active.svg"), '<svg onload="alert(1)"/>');
      writeFileSync(join(root, "big.png"), Buffer.alloc(2 * 1024 * 1024 + 1));
      symlinkSync(join(outside, "secret.png"), join(root, "escape.png"));
      const files = new FileService(root);
      expect(files.readImage("icon.png")).toEqual(png);
      for (const path of ["active.svg", "big.png", "escape.png", join(outside, "secret.png")]) {
        expect(() => files.readImage(path)).toThrow();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
