/**
 * Draws the app icon and saves it as a PNG. Run with Electron, not Node
 * (`scripts/make-mac-app.ts` does that): it uses a hidden browser window as
 * the drawing surface, so no image tool has to be installed.
 *
 *   electron scripts/render-icon.ts <out.png>
 */
import { writeFileSync } from "node:fs";
import { BrowserWindow, app } from "electron";

const out = process.argv.at(-1) ?? "icon.png";
// The glyph is written as a character reference (&#960; is the Greek letter pi), so it cannot be misread.
// macOS icons are a rounded square inset in a 1024 canvas, leaving room for the system's shadow.
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <rect x="100" y="100" width="824" height="824" rx="186" fill="#16161a" stroke="#33333d" stroke-width="6"/>
  <text x="512" y="672" text-anchor="middle" font-family="ui-monospace, Menlo, monospace" font-weight="700" font-size="520" fill="#6fc2a4">&#960;</text>
</svg>`;

app.dock?.hide();
void app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1024, height: 1024, show: false, frame: false, transparent: true, webPreferences: { offscreen: true, sandbox: true } });
  await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(`<body style="margin:0;background:transparent">${svg}</body>`)}`);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const image = await win.webContents.capturePage();
  writeFileSync(out, image.resize({ width: 1024, height: 1024 }).toPNG());
  app.exit(image.isEmpty() ? 1 : 0);
});
