import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { copyText } from "../src/client/view/CopyButton.tsx";
import { Markdown } from "../src/client/view/Markdown.tsx";

describe("copy buttons", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("gives every code block in a reply a copy button, outside the scrolling block", () => {
    const html = renderToStaticMarkup(createElement(Markdown, { text: "Run:\n\n```bash\nnpm test\n```\n\nand\n\n```\nplain\n```", fileIndex: null, onOpenFile: () => undefined }));
    expect(html.match(/class="copy-button"/g)).toHaveLength(2);
    expect(html).toContain('<div class="md-code-bar"><span class="md-lang">bash</span><button type="button" class="copy-button" aria-label="Copy code"');
    expect(html).toContain('<pre class="md-code"><code>npm test</code></pre>');
  });

  it("copies the exact text with the clipboard API", async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await expect(copyText("a\n  b <c>")).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith("a\n  b <c>");
  });

  it("falls back to the copy command when the clipboard API is refused", async () => {
    vi.stubGlobal("navigator", { clipboard: { writeText: async () => { throw new Error("denied"); } } });
    const area = { value: "", style: {} as Record<string, string>, setAttribute: vi.fn(), select: vi.fn(), remove: vi.fn() };
    const execCommand = vi.fn(() => true);
    vi.stubGlobal("document", { createElement: () => area, body: { appendChild: vi.fn() }, execCommand });
    await expect(copyText("x")).resolves.toBe(true);
    expect(area.value).toBe("x");
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(area.remove).toHaveBeenCalled();
  });
});
