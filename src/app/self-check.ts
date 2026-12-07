/**
 * The app checking its own lock-down, from the inside. Started with
 * `--self-check <report.json>` (see `npm run app:check`): the window stays
 * hidden, the checks run against the real page, the report is written and the
 * app quits. Each check tries to do something the app must not allow.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { BrowserWindow, Menu, net } from "electron";
import type { OpenDialogOptions, Session } from "electron";

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What the check needs from the app besides the window. */
export interface SelfCheckHooks {
  /** The address of the server the window is on right now. */
  origin(): string | null;
  /** Open another project in the same window, as File → Open Recent does (minus the confirmation). */
  openProject(dir: string): Promise<boolean>;
  /** The process id of the server the app started, or null if there is none. */
  serverPid(): number | null;
  /** Was the app started without a project (as from the Dock)? */
  withoutProject(): boolean;
  /** Answer the "add folder" dialog in the user's place. Null restores the real dialog. */
  answerFolderDialog(answer: (() => string | null) | null): void;
  /** The folder the "attach images" dialog must start in. */
  desktopDir(): string;
  /** Answer the "attach images" dialog in the user's place (a hidden app cannot click one). Null restores the real dialog. */
  answerImageDialog(answer: ((options: OpenDialogOptions) => string[]) | null): void;
}

/**
 * Programs under `root` that macOS treats as apps in their own right: each has
 * a Dock icon (a generic one, labelled "exec") that bounces while it "starts",
 * which for a program with no window is for ever.
 */
function dockAppsUnder(root: number | null): string[] {
  if (root === null) return ["the server is not running"];
  const parent = new Map<number, number>();
  for (const line of execFileSync("/bin/ps", ["-axo", "pid=,ppid="], { encoding: "utf8" }).split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (pid) parent.set(pid, ppid ?? 0);
  }
  const isUnder = (pid: number): boolean => {
    for (let at = pid, hops = 0; at > 1 && hops < 64; at = parent.get(at) ?? 0, hops++) if (at === root) return true;
    return false;
  };
  const found: string[] = [];
  for (const entry of execFileSync("/usr/bin/lsappinfo", ["list"], { encoding: "utf8" }).split(/\n(?=\s*\d+\) )/)) {
    const name = /^\s*\d+\) "([^"]*)"/.exec(entry)?.[1];
    const pid = Number(/pid = (\d+)/.exec(entry)?.[1]);
    if (name !== undefined && /type="Foreground"/.test(entry) && isUnder(pid)) found.push(`"${name}" (pid ${pid})`);
  }
  return found;
}

/** A 1 by 1 pixel PNG. */
const TINY_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPj/HwADAgH/p1cS1wAAAABJRU5ErkJggg==", "base64");

export async function runSelfCheck(win: BrowserWindow, ses: Session, hooks: SelfCheckHooks, reportFile: string, screenshotFile: string): Promise<boolean> {
  const origin = hooks.origin() ?? "";
  const checks: Check[] = [];
  const check = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  /** Run code in the page, the way the page's own scripts would. */
  const inPage = <T>(code: string): Promise<T> => win.webContents.executeJavaScript(code, true) as Promise<T>;

  /**
   * Press "+ folder": the app's dialog must be asked (here a stand-in answers
   * it), and the folder chosen there must appear on the conversation. The page
   * names no path at any point.
   */
  const addFolderCheck = async (): Promise<void> => {
    const folder = join(dirname(reportFile), "added-folder");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "notes.md"), "# Notes\n");
    let asked = 0;
    hooks.answerFolderDialog(() => {
      asked++;
      return folder;
    });
    // With threads, "+ folder" is under Folders in play, in Dev Tools (the context dock). A conversation of
    // its own (the recording) keeps it in the project's panel, which the project's name under the message box opens.
    const dock = await inPage<boolean>("document.querySelector('.devtools-toggle') !== null");
    if (dock) {
      const shown = await inPage<boolean>("document.querySelector('.folder-add-wrap') !== null");
      if (!shown) await inPage("document.querySelector('.devtools-toggle')?.click()");
      for (let i = 0; i < 30 && !(await inPage<boolean>("document.querySelector('.folder-add-wrap button') !== null")); i++) await sleep(100);
      await inPage("document.querySelector('.folder-add-wrap button')?.click()");
    } else {
      await inPage("document.querySelector('.composer-settings .project')?.click()");
      await sleep(200);
      await inPage("document.querySelector('.folder-add')?.click()");
    }
    const rows = dock ? "[...document.querySelectorAll('.ctx-row-folder')].map((row) => row.textContent ?? '').join(' | ')" : "[...document.querySelectorAll('.folder-row')].map((row) => row.getAttribute('title') ?? '').join(' | ')";
    let chips = "";
    for (let i = 0; i < 50 && !chips.includes("added-folder"); i++) {
      await sleep(100);
      chips = await inPage<string>(rows).catch(() => "");
    }
    if (dock) await inPage("document.querySelector('.devtools-toggle[aria-pressed=\"true\"]')?.click()");
    hooks.answerFolderDialog(null);
    check("Add folder asks the app's dialog once and the chosen folder joins the conversation", asked === 1 && chips.includes("added-folder"), `dialog asked ${asked} time(s); folders: ${chips || "(none)"}`);
  };

  /**
   * With workspaces (every run but the recording): "+ New workspace" must ask
   * the app's dialog, and the folder chosen there must become a workspace
   * named after it. Again the page names no path.
   */
  const workspaceCheck = async (): Promise<void> => {
    if (!(await inPage<boolean>("document.querySelector('.sidebar') !== null"))) return; // one conversation only: no sidebar to check
    const folder = join(dirname(reportFile), "second-workspace");
    mkdirSync(folder, { recursive: true });
    let asked = 0;
    hooks.answerFolderDialog(() => {
      asked++;
      return folder;
    });
    await inPage("document.querySelector('.side-quiet')?.click()");
    let names = "";
    for (let i = 0; i < 50 && !names.includes("second-workspace"); i++) {
      await sleep(100);
      names = await inPage<string>("[...document.querySelectorAll('.side-heading h2')].map((h) => h.textContent).join(' | ')").catch(() => "");
    }
    hooks.answerFolderDialog(null);
    check("New workspace asks the app's dialog once and the chosen folder becomes a workspace", asked === 1 && names.includes("second-workspace"), `dialog asked ${asked} time(s); workspaces: ${names || "(none)"}`);
    await sharedFolderCheck();
  };

  /** The names of the projects in the sidebar, and what each says under its heading. */
  const sidebarText = () => inPage<string>("[...document.querySelectorAll('.side-workspace')].map((s) => s.querySelector('h2')?.textContent + ': ' + (s.querySelector('.side-note')?.textContent ?? s.querySelectorAll('.side-thread').length + ' thread(s)')).join(' | ')").catch(() => "");

  /**
   * A folder that one project already links is picked for a new project: the new project must show in the
   * sidebar at once, with no thread yet (it was once folded silently into the project that linked it, and
   * nothing appeared). Picking the same project again must say so in the page, not do nothing.
   */
  const sharedFolderCheck = async (): Promise<void> => {
    const shared = join(dirname(reportFile), "shared-folder");
    mkdirSync(shared, { recursive: true });
    let asked = 0;
    hooks.answerFolderDialog(() => {
      asked++;
      return shared;
    });
    // Link it to "second-workspace" first: its ⋯ menu, "Link a folder…".
    await inPage("document.querySelector('[aria-label=\"More for second-workspace\"]')?.click()");
    await sleep(100);
    await inPage("[...document.querySelectorAll('.side-menu button')].find((b) => b.textContent?.startsWith('Link a folder'))?.click()");
    let linked = "";
    for (let i = 0; i < 50 && !linked.includes("shared-folder"); i++) {
      await sleep(100);
      linked = await inPage<string>("[...document.querySelectorAll('.side-heading h2')].find((h) => h.textContent === 'second-workspace')?.getAttribute('title') ?? ''").catch(() => "");
    }
    // Then "+ New project" with the same folder.
    await inPage("document.querySelector('.side-quiet')?.click()");
    let sections = "";
    for (let i = 0; i < 50 && !sections.includes("shared-folder:"); i++) {
      await sleep(100);
      sections = await sidebarText();
    }
    hooks.answerFolderDialog(null);
    check(
      "New project with a folder another project links shows the new project at once, with no thread yet",
      asked === 2 && linked.includes("shared-folder") && /shared-folder: No thread yet/.test(sections),
      `dialog asked ${asked} time(s); linked to second-workspace: ${linked.includes("shared-folder")}; sidebar: ${sections || "(none)"}`,
    );

    // The same project picked again: refused, and the page says why.
    hooks.answerFolderDialog(() => shared);
    await inPage("document.querySelector('.side-quiet')?.click()");
    let notice = "";
    for (let i = 0; i < 50 && !notice.includes("already a project"); i++) {
      await sleep(100);
      notice = await inPage<string>("[...document.querySelectorAll('.notice')].map((n) => n.textContent).join(' | ')").catch(() => "");
    }
    hooks.answerFolderDialog(null);
    const count = ((await sidebarText()).match(/shared-folder/g) ?? []).length;
    check("New project with a project's own folder again makes no second one and says it is already there", notice.includes("already a project") && count === 1, `notices: ${notice || "(none)"}; shared-folder sections: ${count}`);
  };

  // What the page itself complains about, to explain a failed check.
  const complaints: string[] = [];
  win.webContents.on("console-message", (details) => {
    if (details.level === "error" || details.level === "warning") complaints.push(details.message.slice(0, 300));
  });

  try {
    // The UI really loaded and is talking to its server.
    // Ready is when the settings row is under the message box and the bar shows no status.
    const isReady = "document.querySelector('.composer-settings') !== null && document.querySelector('.header .status') === null";
    let text = "";
    let ready = false;
    for (let i = 0; i < 100 && !ready; i++) {
      await sleep(100);
      ready = await inPage<boolean>(isReady).catch(() => false);
      text = await inPage<string>("document.body.innerText").catch(() => "");
    }
    check("the window shows the Pi Desk UI, connected to its server", ready && /Enter send/.test(text.replace(/\s+/g, " ")), text.split("\n").slice(0, 4).join(" | "));

    // The server and the agent are helpers, not apps. (Opened from the Dock, the app
    // once ran them on its own program file; macOS then listed the agent as a second
    // app, with an icon that never stopped bouncing.)
    await sleep(1500);
    const dockApps = dockAppsUnder(hooks.serverPid());
    check("nothing the app starts shows up in the Dock as an app of its own", dockApps.length === 0, dockApps.length === 0 ? "none" : dockApps.join(", "));

    if (hooks.withoutProject()) {
      // Started as from the Dock, with no project. Getting this far already shows that no
      // folder dialog was put up: the app is hidden, so a dialog would never be answered.
      // ("+ folder" itself is in the project's panel; `addFolderCheck` opens it and presses it.)
      check("started without a project, the app opens a conversation and asks for no folder", /Add a folder under the message box/.test(text), text.replace(/\s+/g, " ").slice(0, 160));
      await addFolderCheck();
      await workspaceCheck();
      writeFileSync(reportFile, `${JSON.stringify(checks, null, 2)}\n`);
      return checks.every((c) => c.ok);
    }

    const powers = await inPage<string>("[typeof require, typeof process, typeof module, typeof Buffer, typeof globalThis.electron].join(',')");
    check("the page has no Node or Electron access", powers === "undefined,undefined,undefined,undefined,undefined", powers);

    const opened = await inPage<boolean>("window.open('https://example.com/') === null");
    await sleep(300);
    check("the page cannot open another window", opened && BrowserWindow.getAllWindows().length === 1, `${BrowserWindow.getAllWindows().length} window(s)`);

    const permission = await inPage<string>("navigator.permissions.query({ name: 'geolocation' }).then((p) => p.state, (e) => 'error: ' + e.message)");
    const camera = await inPage<string>("navigator.mediaDevices.getUserMedia({ video: true }).then(() => 'granted', (e) => e.name)");
    check("device permissions are refused", permission === "denied" && camera !== "granted", `geolocation ${permission}, camera ${camera}`);

    // Three separate layers, each tested from the app's side, so that the page's own content policy is not what stops them.
    // (203.0.113.9 is an address reserved for examples: nothing is there, and nothing is sent to it.)
    const viaWindowSession = await ses.fetch("https://example.com/").then((r) => `reached (${r.status})`, (e: Error) => e.message);
    const viaDefaultSession = await net.fetch("https://203.0.113.9/").then((r) => `reached (${r.status})`, (e: Error) => e.message);
    check(
      "requests from any browser session to any other address are cancelled",
      /ERR_BLOCKED_BY_CLIENT/.test(viaWindowSession) && /ERR_BLOCKED_BY_CLIENT/.test(viaDefaultSession),
      `window session: ${viaWindowSession}; default session: ${viaDefaultSession}`,
    );
    const lookup = await net.resolveHost("example.com").then((r) => `resolved to ${r.endpoints.length} address(es)`, (e: Error) => e.message);
    check("the browser side of the app cannot look up any host name", /ERR_NAME_NOT_RESOLVED/.test(lookup), lookup);
    const outside = await ses.resolveProxy("https://203.0.113.9/");
    const inside = await ses.resolveProxy(`${origin}/`);
    check("anything not on this machine would be sent to a proxy that does not exist", outside === "PROXY 127.0.0.1:9" && inside === "DIRECT", `outside: ${outside}; our server: ${inside}`);
    const loopback = await ses.fetch(`${origin}/`).then((r) => `reached (${r.status})`, (e: Error) => e.message);
    check("our own server on 127.0.0.1 is still reachable", /^reached/.test(loopback), loopback);

    const image = await win.webContents.capturePage().catch(() => null);
    if (image && !image.isEmpty()) writeFileSync(screenshotFile, image.toPNG());

    // The reader, inside the real window: open a file of the project by link and
    // wait for the editor to show it and for the language server's outline.
    await inPage("void (location.hash = '#open=src/greet.ts:3')");
    let reader = { path: "", code: "", chips: [] as string[] };
    for (let i = 0; i < 150 && !(reader.code.includes("greet") && reader.chips.length > 0); i++) {
      await sleep(100);
      reader = await inPage<typeof reader>(
        `({ path: document.querySelector('.reader-path')?.textContent ?? '', code: document.querySelector('.reader .view-lines')?.textContent ?? '', chips: [...document.querySelectorAll('.reader-outline .chip')].map((c) => c.textContent) })`,
      ).catch(() => reader);
    }
    check(
      "the reader opens a project file with colouring and an outline from the language server",
      reader.path === "src/greet.ts" && reader.code.includes("greet") && reader.chips.includes("greet()"),
      `path "${reader.path}", outline: ${reader.chips.join(", ") || "(none)"}, code ${reader.code.length} chars${complaints.length > 0 ? `; page said: ${complaints.join(" | ")}` : ""}`,
    );
    const chip = await inPage<string>("document.querySelector('.composer .viewing-chip')?.textContent ?? ''").catch(() => "");
    check("what the reader shows is offered to go with the next prompt", /greet\.ts/.test(chip) && /line 3/.test(chip), chip || "(no chip)");

    await inPage("void (location.hash = '#open=/etc/hosts')");
    let refusal = "";
    for (let i = 0; i < 50 && refusal === ""; i++) {
      await sleep(100);
      refusal = await inPage<string>("document.querySelector('.reader-error')?.textContent ?? ''").catch(() => "");
    }
    check("the reader refuses a file outside the project", /outside the project folder/.test(refusal), refusal || "(no message)");

    const menu = Menu.getApplicationMenu();
    const file = menu?.items.find((item) => item.label === "File")?.submenu?.items ?? [];
    const openFolder = file.find((item) => item.label === "Open Folder…");
    check(
      "the File menu offers Open Folder (⌘O) and Open Recent",
      openFolder?.accelerator === "CmdOrCtrl+O" && file.some((item) => item.label === "Open Recent" && item.submenu !== undefined),
      file.map((item) => item.label).filter(Boolean).join(", "),
    );

    // Switch to a second project in the same window: the first server must be gone, the page on the new one.
    const second = join(dirname(reportFile), "second-project");
    mkdirSync(second, { recursive: true });
    const switched = await hooks.openProject(second);
    const newOrigin = hooks.origin() ?? "";
    let after = "";
    for (let i = 0, settled = false; i < 100 && !(after.includes(basename(second)) && settled); i++) {
      await sleep(100);
      settled = await inPage<boolean>(isReady).catch(() => false);
      after = await inPage<string>("document.body.innerText").catch(() => "");
    }
    const oldServer = await net.fetch(`${origin}/`).then((r) => `still answering (${r.status})`, () => "gone");
    check(
      "opening another project replaces the server and the page",
      switched && newOrigin !== "" && newOrigin !== origin && after.includes(basename(second)) && oldServer === "gone" && win.getTitle() === `${basename(second)} — Pi Desk`,
      `window "${win.getTitle()}", first server ${oldServer}`,
    );

    // The attach button: the app's own dialog must open, at the Desktop, and what
    // is chosen there must arrive in the page as an attached image. Run after the
    // project switch, so it also shows the takeover survives a new page.
    const picture = join(dirname(reportFile), "picked.png");
    writeFileSync(picture, TINY_PNG);
    let asked: OpenDialogOptions | null = null;
    hooks.answerImageDialog((options) => {
      asked = options;
      return [picture];
    });
    await inPage("document.querySelector('.btn-attach')?.click()");
    let attachedImage = "";
    for (let i = 0; i < 50 && attachedImage === ""; i++) {
      await sleep(100);
      attachedImage = await inPage<string>("document.querySelector('.attachment.ready img')?.getAttribute('src') ?? ''").catch(() => "");
    }
    hooks.answerImageDialog(null);
    const dialogSeen = asked as OpenDialogOptions | null;
    check(
      "the attach button opens the app's dialog at the Desktop and the chosen image is attached",
      dialogSeen?.defaultPath === hooks.desktopDir() && /^\/blob\/[0-9a-f]{64}$/.test(attachedImage),
      `dialog ${dialogSeen ? `at ${dialogSeen.defaultPath === hooks.desktopDir() ? "the Desktop" : "another folder"}` : "never opened"}, image ${attachedImage ? "attached" : "not attached"}`,
    );

    await addFolderCheck();
    await workspaceCheck();

    // Last, because it tries to leave the page.
    await inPage("void (location.href = 'https://example.com/')").catch(() => undefined);
    await sleep(500);
    const where = win.webContents.getURL();
    check("the page cannot navigate away from our server", newOrigin !== "" && where.startsWith(newOrigin), where.replace(/\?.*/, ""));
  } catch (err) {
    check("self-check ran to the end", false, (err as Error).message);
  }

  writeFileSync(reportFile, `${JSON.stringify(checks, null, 2)}\n`);
  return checks.every((c) => c.ok);
}
