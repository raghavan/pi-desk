/**
 * Regression tests for the page (browser side), from a review of it. Each one
 * states something that was once wrong on screen and must stay right: an
 * error left in the banner, a link to the wrong file, a key that did two
 * things, text too faint to read. Only what can be shown without a DOM is here.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { NOT_CONNECTED, initialUiState, uiReducer } from "../src/client/state/ui-reducer.ts";
import { formatTokens } from "../src/client/view-model/header.ts";
import { mayAnswerQuestion, mayArchive, mayStopRun } from "../src/client/view-model/keys.ts";
import type { KeyFacts, KeyPlace } from "../src/client/view-model/keys.ts";
import { buildFileIndex, linkifyText } from "../src/client/view-model/linkify.ts";
import { cardFile, joinPath, outputLineLink } from "../src/client/view-model/links.ts";
import { frontPanel, panelOrder } from "../src/client/view-model/panels.ts";
import { titleFromMessage } from "../src/shared/hub.ts";
import { MAX_INTENT_CHARS, normalizeIntentCall } from "../src/shared/intent.ts";
import { formatViewing, parseViewing } from "../src/shared/viewing.ts";

describe("state: errors left on screen", () => {
  it("'Not connected to the server.' leaves the banner once the connection is back", () => {
    let state = uiReducer(initialUiState, { type: "conn", status: "closed" });
    state = uiReducer(state, { type: "send_failed", error: NOT_CONNECTED });
    expect(state.error).toBe("Not connected to the server.");
    state = uiReducer(state, { type: "conn", status: "connecting" });
    state = uiReducer(state, { type: "conn", status: "open" });
    // The header no longer says "disconnected"; the banner must not go on saying it.
    expect(state.error).toBeNull();
  });

  it("any other error stays through a reconnect, until it is dismissed", () => {
    let state = uiReducer(initialUiState, { type: "send_failed", error: "The folder is not there any more." });
    state = uiReducer(state, { type: "conn", status: "closed" });
    state = uiReducer(state, { type: "conn", status: "open" });
    expect(state.error).toBe("The folder is not there any more.");
  });
});

describe("tool cards: which file a line of output names", () => {
  it("a grep line for a file with a date in its name links to that file and line", () => {
    const link = outputLineLink("grep", { pattern: "hello" }, "docs/2026-01-15-notes.md:3: hello", "/work/app");
    expect(link?.target).toEqual({ path: "/work/app/docs/2026-01-15-notes.md", line: 3 });
  });

  it("a grep line for a file named like 'step-2-plan.md' links to the whole name", () => {
    const link = outputLineLink("grep", { pattern: "x" }, "step-2-plan.md:14:x marks it", "/work/app");
    expect(link?.target).toEqual({ path: "/work/app/step-2-plan.md", line: 14 });
  });

  it("a grep context line ('path-12- text') still links, when the line is not a matching line", () => {
    const link = outputLineLink("grep", { pattern: "x" }, "src/a.ts-12-  const x = 1;", "/work/app");
    expect(link?.target).toEqual({ path: "/work/app/src/a.ts", line: 12 });
  });

  it("a card for a file in the home folder ('~/…') links to it as written, not to a path under the project folder", () => {
    // Pi's tools and the reader (`file-service.ts`) both read "~/" as the home folder; `linkifyText` links it as written.
    const target = cardFile("read", { path: "~/notes/a.md" }, "/work/app");
    expect(target?.path).toBe("~/notes/a.md");
    expect(joinPath("/work/app", "~")).toBe("~");
    // Only "~" as a whole first part is the home folder: "~draft.md" is a file's name.
    expect(joinPath("/work/app", "~draft.md")).toBe("/work/app/~draft.md");
  });
});

describe("replies: file names made into links", () => {
  it("a project file under a folder with a non-ASCII name never becomes a link to another file at the top of the disk", () => {
    const index = buildFileIndex(["日本/src/a.ts"], "/work/app");
    const targets = linkifyText("see 日本/src/a.ts for it", index).flatMap((segment) => (typeof segment === "string" ? [] : [segment.target.path]));
    // Either the project's file or no link at all; never "/src/a.ts" at the top of the disk.
    expect(targets).not.toContain("/src/a.ts");
  });

  it("a path cut out of a longer expression ('${dir}/src/a.ts') is not a link; one after a space, a bracket or a quote is", () => {
    const index = buildFileIndex(["src/a.ts"], "/work/app");
    const targets = (text: string) => linkifyText(text, index).flatMap((segment) => (typeof segment === "string" ? [] : [segment.target.path]));
    expect(targets("run ${dir}/src/a.ts now")).toEqual([]);
    for (const text of ["see src/a.ts", "(src/a.ts)", '"src/a.ts"', "**src/a.ts**", "src/a.ts", "a,src/a.ts"]) expect(targets(text), text).toEqual(["src/a.ts"]);
    expect(targets("open /work/lib/src/a.ts")).toEqual(["/work/lib/src/a.ts"]);
  });
});

describe("the viewing header", () => {
  it("a selection with a line of five backticks survives the round trip and does not spill into the message", () => {
    const selection = "before\n`````\nafter";
    const sent = formatViewing({ path: "docs/guide.md", startLine: 1, endLine: 3, selection }, "What is this?");
    const read = parseViewing(sent);
    expect(read.message).toBe("What is this?");
    expect(read.viewing?.selection).toBe(selection);
  });

  it("a message stored with the four-backtick fence is still read", () => {
    const stored = "[Viewing a.ts:1-2]\n````\nconst a = 1;\n````\n\nWhy?";
    expect(parseViewing(stored)).toEqual({ viewing: { path: "a.ts", startLine: 1, endLine: 2, selection: "const a = 1;" }, message: "Why?" });
  });
});

describe("wording of figures and titles", () => {
  it("just under a million tokens reads '1M', never '1000k'", () => {
    expect([999_499, 999_500, 999_950, 1_000_000].map(formatTokens)).toEqual(["999k", "1M", "1M", "1M"]);
  });

  it("a thread title cut at 70 characters never ends in half an emoji", () => {
    const title = titleFromMessage(`${"a".repeat(68)}😀 and then some more words`);
    // A lone surrogate is drawn as "�" in the sidebar and the header.
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(title)).toBe(false);
  });

  it("an intent cut at its longest never ends in half an emoji, and is no longer than allowed", () => {
    const call = normalizeIntentCall({ change: "set", intent: `${"a".repeat(MAX_INTENT_CHARS - 2)}😀 and more` });
    expect(call?.intent).toBeDefined();
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(call?.intent ?? "")).toBe(false);
    expect((call?.intent ?? "").length).toBeLessThanOrEqual(MAX_INTENT_CHARS);
  });
});

// ---- contrast, computed from the stylesheet's own variables --------------------------------

const css = readFileSync(fileURLToPath(new URL("../src/client/view/styles.css", import.meta.url)), "utf8");

function variables(block: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const match of block.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)) found[match[1] as string] = match[2] as string;
  return found;
}
const darkVars = variables(css.slice(0, css.indexOf("@media (prefers-color-scheme: light)")));
const lightStart = css.indexOf("@media (prefers-color-scheme: light)");
const lightVars = { ...darkVars, ...variables(css.slice(lightStart, css.indexOf("* {", lightStart))) };

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** The colour variable the last rule for `selector` gives its text. */
function textColourOf(selector: string): string | null {
  let colour: string | null = null;
  for (const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = (rule[1] as string).split(",").map((s) => s.trim());
    if (!selectors.includes(selector)) continue;
    const declared = /(?:^|[;\s])color:\s*var\(--([a-z0-9-]+)\)/.exec(rule[2] as string);
    if (declared) colour = declared[1] as string;
  }
  return colour;
}

describe("contrast of small text that carries information (WCAG AA: 4.5:1)", () => {
  // What these say: "You allowed this once." / "Blocked by Pi Desk's rules. You were not asked." (.tool-remark),
  // "Stopped by you." / "The response was cut off." (.ending), "Paused after Pi stopped." (.queue-state),
  // the first line of an empty thread (.empty), the intent Pi replaced (.intent-was).
  for (const selector of [".tool-remark", ".ending", ".queue-state", ".empty", ".intent-was"]) {
    it(`${selector} can be read on the page background, in the dark and the light scheme`, () => {
      const variable = textColourOf(selector);
      expect(variable).not.toBeNull();
      for (const scheme of [darkVars, lightVars]) {
        const ratio = contrast(scheme[variable as string] as string, scheme["bg"] as string);
        expect(ratio).toBeGreaterThanOrEqual(4.5);
      }
    });
  }

  it("muted text can be read on every surface (the page, a panel, a raised chip) in both schemes", () => {
    for (const scheme of [darkVars, lightVars]) {
      for (const surface of ["bg", "surface", "surface-2"]) expect(contrast(scheme["muted"] as string, scheme[surface] as string), surface).toBeGreaterThanOrEqual(4.5);
    }
  });
});

// ---- one key press, one thing ----------------------------------------------------------------

/** A plain press on the page, with the conversation on screen and nothing over it. */
const press = (over: Partial<KeyFacts> = {}): KeyFacts => ({ handled: false, repeat: false, composing: false, dialogOpen: false, conversationShown: true, place: "page", ...over });
const PLACES: KeyPlace[] = ["page", "composer", "empty-composer", "field", "code-editor"];

describe("keys: answering the open permission question (⌘↵, ⇧⌘↵, ⌘D)", () => {
  it("answers from the page and from the empty message box, as the hints on the buttons say", () => {
    expect(PLACES.filter((place) => mayAnswerQuestion(press({ place })))).toEqual(["page", "empty-composer"]);
  });

  it("does not answer when ⌘↵ sent a draft: the message box used the press", () => {
    expect(mayAnswerQuestion(press({ place: "composer", handled: true }))).toBe(false);
    expect(mayAnswerQuestion(press({ place: "composer" }))).toBe(false); // ⌘D with a draft in the box
  });

  it("does not answer from a text field or the code editor, where the same keys are the field's own", () => {
    expect(mayAnswerQuestion(press({ place: "field" }))).toBe(false); // the intent editor, a rename box, the thread title
    expect(mayAnswerQuestion(press({ place: "code-editor" }))).toBe(false); // ⌘D there selects the next match
  });

  it("does not answer a later question because the key is still held down", () => {
    expect(mayAnswerQuestion(press({ repeat: true }))).toBe(false);
  });

  it("does not answer while a character is being composed, under a dialog, or from the library", () => {
    expect(mayAnswerQuestion(press({ composing: true }))).toBe(false);
    expect(mayAnswerQuestion(press({ dialogOpen: true }))).toBe(false); // also the enlarged picture
    expect(mayAnswerQuestion(press({ conversationShown: false }))).toBe(false);
  });
});

describe("keys: Esc stops Pi's run only when it was pressed for that", () => {
  it("stops from the page and from the message box", () => {
    expect(PLACES.filter((place) => mayStopRun(press({ place })))).toEqual(["page", "composer", "empty-composer"]);
  });

  it("does not stop when Esc closed something (a menu, the intent editor), cancelled a composition, or was for a dialog", () => {
    expect(mayStopRun(press({ handled: true }))).toBe(false);
    expect(mayStopRun(press({ composing: true }))).toBe(false);
    expect(mayStopRun(press({ dialogOpen: true }))).toBe(false);
  });

  it("does not stop from the editor (Esc closes its find box) or from another text field", () => {
    expect(mayStopRun(press({ place: "code-editor" }))).toBe(false);
    expect(mayStopRun(press({ place: "field" }))).toBe(false);
  });

  it("does not stop a run in a thread that is not on screen (the library is shown)", () => {
    expect(mayStopRun(press({ conversationShown: false }))).toBe(false);
  });
});

describe("keys: Shift+A archives the open thread", () => {
  it("only from the conversation, outside any text, with no menu or dialog open", () => {
    expect(mayArchive({ ...press(), menuOpen: false })).toBe(true);
    expect(mayArchive({ ...press(), menuOpen: true })).toBe(false);
    expect(mayArchive({ ...press({ conversationShown: false }), menuOpen: false })).toBe(false); // the library: no thread is shown
    expect(mayArchive({ ...press({ dialogOpen: true }), menuOpen: false })).toBe(false);
    expect(mayArchive({ ...press({ repeat: true }), menuOpen: false })).toBe(false);
    for (const place of ["composer", "empty-composer", "field", "code-editor"] as const) expect(mayArchive({ ...press({ place }), menuOpen: false }), place).toBe(false); // there "A" is a letter
  });
});

// ---- the panels beside the conversation ------------------------------------------------------

describe("side panels: which one stays beside the conversation in a narrow row", () => {
  const open = (reader: boolean, dock: boolean, context: boolean) => ({ reader, dock, context });

  it("the panel opened last is in front", () => {
    let order = panelOrder([], open(false, true, false));
    expect(frontPanel(order)).toBe("dock");
    order = panelOrder(order, open(false, true, true));
    expect(order).toEqual(["dock", "context"]);
    expect(frontPanel(order)).toBe("context");
  });

  it("closing the front panel brings back the one opened before it", () => {
    const order = panelOrder(["dock", "context", "reader"], open(false, true, true));
    expect(order).toEqual(["dock", "context"]);
    expect(frontPanel(panelOrder(order, open(false, true, false)))).toBe("dock");
    expect(frontPanel(panelOrder(order, open(false, false, false)))).toBeUndefined();
  });

  it("a panel asked for again while open comes to the front (a file link, with the reader behind the artifacts)", () => {
    expect(panelOrder(["reader", "dock"], open(true, true, false), "reader")).toEqual(["dock", "reader"]);
    expect(panelOrder(["reader", "dock"], open(true, true, false), "context")).toEqual(["reader", "dock"]); // not open: nothing to bring
  });

  it("nothing changes when nothing was opened or closed", () => {
    const order = panelOrder(["context", "reader"], open(true, false, true));
    expect(order).toEqual(["context", "reader"]);
  });
});

describe("sidebar top", () => {
  it("shows no π desk logo", () => {
    const sidebar = readFileSync(fileURLToPath(new URL("../src/client/view/Sidebar.tsx", import.meta.url)), "utf8");
    expect(sidebar).not.toContain("π desk");
    expect(sidebar).not.toContain('className="brand"');
  });
});
