/**
 * The reader's notes, rendered to HTML without a browser.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EditorFailed } from "../src/client/view/Reader.tsx";

describe("the reader when its editor does not load", () => {
  it("says so and offers to reload the window, instead of Opening…", () => {
    const html = renderToStaticMarkup(createElement(EditorFailed, { onReload: () => {} }));
    expect(html).toContain('role="alert"');
    expect(html).toContain("editor did not load");
    expect(html).toMatch(/<button[^>]*>Reload the window<\/button>/);
    expect(html).not.toContain("Opening…");
  });
});
