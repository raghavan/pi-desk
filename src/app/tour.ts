/**
 * A recorded walk through the app, for a video: the real window, the real
 * server, the real Pi, driven the way a person would drive them, with a
 * picture of the window taken several times a second.
 *
 *   npm run app:tour          (scripts/app-tour.ts starts the app with PI_DESK_TOUR_DIR set)
 *
 * It runs in a scratch settings folder, session store and knowledge base, on
 * a scratch project, so nothing of yours is shown or touched. The window is
 * not on screen; the pictures are of the window's own contents, so nothing
 * else on the screen can be in them. The model is really called.
 *
 * The steps are plain: find a control by what it says, click it, type, wait
 * for Pi to finish. A step that cannot find its control fails the tour and
 * says which, so the video is never a recording of something else.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BrowserWindow } from "electron";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const FRAME_MS = 250;

export async function runTour(win: BrowserWindow, dir: string): Promise<boolean> {
  const frames = join(dir, "frames");
  mkdirSync(frames, { recursive: true });
  win.setContentSize(1440, 900);
  const inPage = <T>(code: string): Promise<T> => win.webContents.executeJavaScript(code, true) as Promise<T>;
  const log: string[] = [];
  const note = (line: string) => {
    log.push(`${new Date().toISOString()} ${line}`);
    writeFileSync(join(dir, "tour.log"), `${log.join("\n")}\n`);
  };

  // One picture of the window every quarter second, numbered, for as long as the tour runs.
  let frame = 0;
  let taking = false;
  const camera = setInterval(() => {
    if (taking) return;
    taking = true;
    void win.webContents
      .capturePage()
      .then((image) => {
        if (!image.isEmpty()) writeFileSync(join(frames, `f${String(frame++).padStart(5, "0")}.jpg`), image.toJPEG(88));
      })
      .catch(() => undefined)
      .finally(() => (taking = false));
  }, FRAME_MS);

  /** A line along the bottom of the window saying what is being shown. Part of the recording, not of the app. */
  const spoken: Array<{ frame: number; text: string; say: string }> = [];
  const caption = (text: string, say?: string) => {
    // What is said with it (the narration is added afterwards, by scripts/app-tour.ts): the caption in words a voice can say.
    spoken.push({ frame, text, say: say ?? text });
    writeFileSync(join(dir, "captions.json"), JSON.stringify(spoken));
    return showCaption(text);
  };
  const showCaption = (text: string) =>
    inPage(`(() => {
      let bar = document.getElementById("tour-caption");
      if (!bar) {
        bar = document.createElement("div");
        bar.id = "tour-caption";
        bar.style.cssText = "position:fixed;left:50%;bottom:18px;transform:translateX(-50%);z-index:99;max-width:70%;padding:8px 16px;border:1px solid #6fc2a4;border-radius:999px;background:rgba(15,26,22,.94);color:#e4e2dd;font:600 14px ui-monospace,Menlo,monospace;pointer-events:none;box-shadow:0 0 24px rgba(111,194,164,.25)";
        document.body.appendChild(bar);
      }
      bar.textContent = ${JSON.stringify(text)};
      bar.style.display = ${JSON.stringify(text)} === "" ? "none" : "block";
    })()`);

  /** Wait until `test` (page code) is true. Throws with `what` when it never is. */
  const until = async (what: string, test: string, timeoutMs = 20_000) => {
    const start = Date.now();
    while (!(await inPage<boolean>(`Boolean(${test})`).catch(() => false))) {
      if (Date.now() - start > timeoutMs) throw new Error(`never happened: ${what}`);
      await sleep(200);
    }
  };
  /** Click the first control matching `selector` whose text or label contains `text`. */
  const click = async (selector: string, text = "") => {
    const done = await inPage<boolean>(`(() => {
      const wanted = ${JSON.stringify(text)}.toLowerCase();
      const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => !e.disabled && (wanted === "" || (e.textContent + " " + (e.getAttribute("aria-label") ?? "") + " " + (e.getAttribute("title") ?? "")).toLowerCase().includes(wanted)));
      if (!el) return false;
      el.scrollIntoView({ block: "nearest" });
      el.click();
      return true;
    })()`);
    if (!done) throw new Error(`no control to click: ${selector} "${text}"`);
    await sleep(500);
  };
  /** Type into whatever has the focus, a few characters at a time, as a person would be seen to. */
  const type = async (text: string) => {
    for (let i = 0; i < text.length; i += 3) {
      await win.webContents.insertText(text.slice(i, i + 3));
      await sleep(45);
    }
    await sleep(300);
  };
  const key = async (keyCode: string, modifiers: Array<"meta" | "shift"> = []) => {
    win.webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
    win.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
    await sleep(600);
  };
  /** Click in the editor on the first place `text` is written, as a mouse would: the cursor then stands on that name. */
  const clickCode = async (text: string, nth = 0) => {
    const at = await inPage<{ x: number; y: number } | null>(`(() => {
      const walker = document.createTreeWalker(document.querySelector(".reader-code .view-lines") ?? document.body, NodeFilter.SHOW_TEXT);
      let seen = 0;
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        // The editor writes spaces as no-break spaces; the names themselves are as in the file.
        const index = (node.textContent ?? "").indexOf(${JSON.stringify(text)});
        if (index === -1 || seen++ < ${nth}) continue;
        const range = document.createRange();
        range.setStart(node, index + 1);
        range.setEnd(node, index + 2);
        const box = range.getBoundingClientRect();
        return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) };
      }
      return null;
    })()`);
    if (!at) throw new Error(`not in the code shown: ${text}`);
    win.webContents.sendInputEvent({ type: "mouseMove", x: at.x, y: at.y });
    win.webContents.sendInputEvent({ type: "mouseDown", x: at.x, y: at.y, button: "left", clickCount: 1 });
    win.webContents.sendInputEvent({ type: "mouseUp", x: at.x, y: at.y, button: "left", clickCount: 1 });
    await sleep(400);
  };
  const status = () => inPage<string>(`document.querySelector(".header .status")?.textContent ?? ""`);
  /** Pi was given something to do: wait until it has started, then until it is done. Questions are allowed as they come. */
  const untilDone = async (what: string, timeoutMs = 8 * 60_000) => {
    const start = Date.now();
    let began = false;
    for (;;) {
      const now = await status();
      if (/needs your answer/.test(now)) await inPage(`document.querySelector(".ask-once")?.click()`);
      else if (/working|retrying|compacting/.test(now)) began = true;
      else if (/ready/.test(now) && (began || Date.now() - start > 15_000)) break;
      else if (/crashed|stopped/.test(now)) throw new Error(`Pi stopped during: ${what}`);
      if (Date.now() - start > timeoutMs) throw new Error(`Pi did not finish: ${what}`);
      await sleep(500);
    }
    await sleep(1500);
  };

  let ok = true;
  try {
    await until("the app is ready", `/ready/.test(document.querySelector(".header .status")?.textContent ?? "") && document.querySelector(".sidebar")`, 60_000);
    await caption("Pi Desk: one window for every thread of work", "This is Pie Desk. One window for every thread of work.");
    await sleep(2500);

    await caption("⌘N: a new thread, with its own worktree and branch", "Command N starts a new thread. It gets its own work tree and its own branch.");
    await key("n", ["meta"]);
    await until("the new thread dialog", `document.querySelector(".dialog input")`);
    await type("Offline save queue");
    await sleep(2500);
    await click(".dialog .btn-send", "Create thread");
    await until("the new thread is shown", `/Offline save queue/.test(document.querySelector(".thread-title")?.textContent ?? "") && /ready/.test(document.querySelector(".header .status")?.textContent ?? "")`, 60_000);
    await caption("The thread works in its own checkout: feat/offline-save-queue", "The thread now works in its own checkout, so other threads never touch its files.");
    await sleep(3000);

    // So that the recording is of the work and not of a row of permission questions. The mode is kept per
    // working folder, and this thread's is its own worktree, so it is chosen here.
    await click(".header-button.mode");
    await caption("Local work runs without asking; anything that reaches the internet still asks", "Local work runs without asking. Anything that reaches the internet still asks first.");
    await sleep(1500);
    await click(".panel-row", "Auto-approve local");
    await sleep(1500);
    await inPage(`document.querySelector(".header-button.mode")?.click()`);
    await sleep(500);

    await caption("Ask Pi about the code", "Ask Pie about the code, and it reads the files and answers.");
    await inPage(`document.querySelector(".composer textarea")?.focus()`);
    await type("Read src/queue.ts and src/sync.ts. In three short sentences: what happens to a save made while offline, and what is missing?");
    await key("Enter");
    await untilDone("the question");
    await sleep(2000);

    // The code reader: a file named in the conversation opens beside it, and names in the code lead on.
    await caption("Every file Pi names is a link. Click one and the code opens beside the conversation", "Every file Pie names is a link. Click one, and the code opens beside the conversation.");
    await sleep(1500);
    await click(".timeline .filelink, .tool .filelink", "sync.ts");
    await until("the reader shows sync.ts", `/sync\\.ts/.test(document.querySelector(".reader-path")?.textContent ?? "") && document.querySelector(".reader-code .view-line")`, 30_000);
    await sleep(2500);
    await caption("It is an editor with the language server behind it: the outline, types on hover", "It is a real code editor with the language server behind it.");
    await sleep(3500);
    await caption("F12 or ⌘-click on a name goes to where it is defined", "Press F twelve, or command click, on a name, and it goes to where that name is defined.");
    await clickCode("enqueue", 1); // the call, not the import above it
    await sleep(900);
    await key("F12");
    await until("the definition in queue.ts", `/queue\\.ts/.test(document.querySelector(".reader-path")?.textContent ?? "")`, 30_000);
    await sleep(3500);
    await caption("References: every caller of a function, across the project", "Ask for references, and it lists every caller of the function, across the project.");
    await clickCode("enqueue");
    await sleep(600);
    await click(".reader-bar .link", "references");
    await until("the list of references", `document.querySelectorAll(".reader-refs li").length > 0`, 30_000);
    await sleep(3500);
    await caption("Click a caller and you are there. Back takes you back", "Click a caller, and you are there. Back takes you back.");
    await click(".reader-refs li button", "sync.ts");
    await until("back in sync.ts", `/sync\\.ts/.test(document.querySelector(".reader-path")?.textContent ?? "")`, 30_000);
    await sleep(3000);
    await click(".reader-bar .icon", "Back");
    await sleep(2500);
    await caption("⌘\\ puts the reader away", "Command backslash puts the reader away.");
    await click(".reader-bar .icon", "Hide reader");
    await sleep(1500);

    await caption("Ask for a data flow diagram: Pi draws it and saves it to the knowledge base", "Ask for a data flow diagram. Pie draws it and saves it to the knowledge base.");
    await click(".thread-actions .link-button", "Data flow diagram");
    await untilDone("the data flow diagram");
    await until("the artifacts panel came up by itself", `document.querySelector(".dock, .dock-tab")`, 30_000);
    await caption("The artifact appears on the right by itself, as it is saved", "The artifact appears on the right by itself, the moment it is saved.");
    await inPage(`document.querySelector(".dock-tab")?.click()`);
    await sleep(5000);

    await caption("Ask for an explainer: scenes, pictures and lines to be spoken", "Now ask for an explainer. Pie writes the scenes, draws a picture for each, and writes the lines to be spoken.");
    await click(".thread-actions .link-button", "Make explainer");
    await untilDone("the explainer", 10 * 60_000);
    await inPage(`document.querySelector(".dock-tab")?.click()`);
    await until("the explainer is in the panel", `[...document.querySelectorAll(".dock-chip")].some((c) => c.querySelector(".dock-chip-glyph")?.textContent === "▶")`, 30_000);
    await inPage(`[...document.querySelectorAll(".dock-chip")].find((c) => c.querySelector(".dock-chip-glyph")?.textContent === "▶")?.click()`);
    await until("the explainer player", `document.querySelector(".dock .explainer-play")`, 20_000);
    await caption("The explainer plays right in the panel", "The explainer shows up in the same panel.");
    await sleep(1500);

    if (await inPage<boolean>(`[...document.querySelectorAll(".dock .explainer-note .link-button")].some((b) => !b.disabled)`)) {
      await caption("Narration is built on this Mac with Kokoro: nothing is sent anywhere", "Its narration is built on this Mac. Nothing is sent anywhere.");
      await click(".dock .explainer-note .link-button", "Build narration");
      await until("narration is built", `/Narrated with Kokoro/.test(document.querySelector(".dock .explainer-note")?.textContent ?? "")`, 5 * 60_000).catch(() => note("narration was not built in time; the explainer plays with captions only"));
    }
    await caption("Play: scene by scene, with captions", "Press play. It runs scene by scene, with captions.");
    await click(".dock .explainer-play");
    await sleep(14_000);
    await inPage(`document.querySelector('.dock .explainer-play[aria-label="Pause"]')?.click()`);

    await caption("Dock it: the panel becomes a column beside the conversation", "Dock the panel, and it becomes a column beside the conversation.");
    await click(".dock-button", "Dock");
    await sleep(3500);
    await caption("Undock it: it floats, and gets out of the way", "Undock it, and it floats, out of the way.");
    await click(".dock-button", "Undock");
    await sleep(2500);
    await caption("Hidden, it is a small tab on the edge. ⌘J brings it back", "Hidden, it is a small tab on the edge. Command J brings it back.");
    await click(".dock-button", "Hide");
    await sleep(3000);
    await key("j", ["meta"]);
    await sleep(2500);
    await key("j", ["meta"]);

    await caption("Save a snapshot: where the thread stands, without the conversation", "Save a snapshot. It records where the thread stands, and never the conversation itself.");
    await click(".thread-actions .link-button", "Save snapshot");
    await until("the snapshot dialog", `document.querySelector(".dialog textarea")`);
    await type("Queue is in memory only. Next: keep it on disk, replay oldest first.");
    await click(".dialog .btn-send", "Save");
    await until("the snapshot came up in the panel", `document.querySelector(".dock")`, 20_000);
    await caption("It comes up, shows itself, and leaves again when you leave it alone", "The panel comes up, shows the snapshot, and leaves again when you leave it alone.");
    await sleep(14_500);

    await caption("Overview: the explainer, context used, memory, folders in play", "The overview shows the explainer, the context used, the memory files, and the folders in play.");
    await click(".view-tabs button", "Overview");
    await sleep(6000);

    await caption("⌘B: the knowledge base shows what this thread has saved", "Command B opens the knowledge base. It shows what this thread has saved, and nothing else.");
    await key("b", ["meta"]);
    await sleep(5000);

    await caption("⌘K: jump to any thread or artifact", "Command K jumps to any thread or artifact.");
    await key("k", ["meta"]);
    await sleep(800);
    await type("data flow");
    await sleep(2500);
    await key("Enter");
    await sleep(4500);
    await key("Escape");
    await caption("Every thread keeps working in the background. ⌘1 to ⌘9 switch between them", "Every thread keeps working in the background. Command one to nine switch between them.");
    await key("2", ["meta"]);
    await sleep(3500);
    await key("1", ["meta"]);
    await sleep(3500);
    await caption("");
    await sleep(800);
    note("tour finished");
  } catch (err) {
    ok = false;
    note(`FAILED: ${err instanceof Error ? err.message : String(err)}`);
    const page = await inPage<string>("document.body.innerText").catch(() => "");
    note(`page said: ${page.replace(/\s+/g, " ").slice(-600)}`);
    await sleep(1000);
  }
  clearInterval(camera);
  await sleep(FRAME_MS * 2);
  spoken.push({ frame, text: "", say: "" }); // where the last caption ends
  note(`${frame} frames`);
  return ok;
}
