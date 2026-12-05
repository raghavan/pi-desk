/**
 * Makes the page's "attach images" button open the Mac file dialog at the
 * Desktop, where screenshots land.
 *
 * The page is an ordinary web page with an ordinary `<input type="file">`, and
 * a web page cannot say which folder its file dialog starts in. The app could
 * give the page a private channel to ask for a dialog (a preload script), but
 * the window is deliberately built without one: the page has no door into the
 * app at all.
 *
 * So the app does it from the outside. Through the browser's own debugging
 * protocol it asks to be told when the page opens a file chooser, shows its own
 * dialog instead, and hands the chosen files to that same `<input>`. The page
 * cannot tell the difference and needs no code for it; in a normal browser the
 * same button simply opens the browser's dialog.
 *
 * Java analogy: a servlet filter around a third-party servlet. The behaviour
 * changes without the servlet knowing or being given a new dependency.
 */
import type { BrowserWindow, OpenDialogOptions } from "electron";
import { IMAGE_EXTENSIONS } from "../shared/images.ts";

/** What the dialog looks like. Pure, so the "starts at the Desktop" promise has a unit test. */
export function imageDialogOptions(desktopDir: string, multiple: boolean): OpenDialogOptions {
  return {
    title: "Attach images",
    buttonLabel: "Attach",
    defaultPath: desktopDir,
    filters: [{ name: "Images", extensions: [...IMAGE_EXTENSIONS] }],
    properties: multiple ? ["openFile", "multiSelections"] : ["openFile"],
  };
}

/** Shows the dialog; resolves to the chosen paths, or none if it was cancelled. */
export type ChooseImages = (multiple: boolean) => Promise<string[]>;

interface FileChooserOpened {
  mode?: string;
  backendNodeId?: number;
}

export function installImagePicker(window: BrowserWindow, choose: ChooseImages, log: (line: string) => void): void {
  const contents = window.webContents;
  const protocol = contents.debugger;

  const intercept = async () => {
    try {
      if (!protocol.isAttached()) protocol.attach("1.3");
      // The protocol only reports page events once the Page domain is switched on.
      await protocol.sendCommand("Page.enable");
      await protocol.sendCommand("Page.setInterceptFileChooserDialog", { enabled: true });
    } catch (err) {
      // Not fatal: the button then opens the default dialog, in whichever folder macOS picks.
      log(`image picker: could not take over the file dialog (${(err as Error).message})`);
    }
  };

  protocol.on("message", (_event, method: string, params: FileChooserOpened) => {
    if (method !== "Page.fileChooserOpened" || params.backendNodeId === undefined) return;
    const input = params.backendNodeId;
    void (async () => {
      try {
        const files = await choose(params.mode === "selectMultiple");
        if (files.length > 0) await protocol.sendCommand("DOM.setFileInputFiles", { files, backendNodeId: input });
      } catch (err) {
        log(`image picker: ${(err as Error).message}`);
      }
    })();
  });

  // Asked again after every page load: opening another project is a new page on a new address.
  contents.on("did-finish-load", () => void intercept());
  void intercept();
}
