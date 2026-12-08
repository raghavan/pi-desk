/**
 * Draws the app icon and saves it as a PNG. Run with Electron, not Node
 * (`scripts/make-mac-app.ts` does that): it uses a hidden browser window as
 * the drawing surface, so no image tool has to be installed.
 *
 *   electron scripts/render-icon.ts <out.png>
 *
 * The icon is the temple π artwork (`assets/pi-logo.webp`, also the README's
 * logo) on a rounded tile. The artwork is not redrawn: it is the same picture,
 * enlarged so the π fills the tile and cut to the tile's shape. Its own cream
 * background becomes the tile.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { BrowserWindow, app } from "electron";

const out = process.argv.at(-1) ?? "icon.png";
const artwork = readFileSync(fileURLToPath(new URL("../assets/pi-logo.webp", import.meta.url)));

// Where the π is in the artwork, which is 1254 pixels square: its middle, and how wide it is.
const ART = { size: 1254, glyphX: 620, glyphY: 610, glyphWidth: 646 };
// macOS icons are a rounded square inset in a 1024 canvas, leaving room for the system's shadow.
const TILE = { x: 100, y: 100, size: 824, radius: 186 };
/** How much of the tile's width the π takes. */
const GLYPH_SHARE = 0.62;

const scale = (TILE.size * GLYPH_SHARE) / ART.glyphWidth;
const side = ART.size * scale;
// Put the middle of the π on the middle of the canvas.
const left = 512 - ART.glyphX * scale;
const top = 512 - ART.glyphY * scale;

const tile = `x="${TILE.x}" y="${TILE.y}" width="${TILE.size}" height="${TILE.size}" rx="${TILE.radius}"`;
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <defs><clipPath id="tile"><rect ${tile}/></clipPath></defs>
  <image href="data:image/webp;base64,${artwork.toString("base64")}" x="${left}" y="${top}" width="${side}" height="${side}" clip-path="url(#tile)"/>
  <rect ${tile} fill="none" stroke="#e3d3bb" stroke-width="5"/>
</svg>`;

app.dock?.hide();
void app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1024, height: 1024, show: false, frame: false, transparent: true, webPreferences: { offscreen: true, sandbox: true } });
  await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(`<body style="margin:0;background:transparent">${svg}</body>`)}`);
  await new Promise((resolve) => setTimeout(resolve, 500));
  const image = await win.webContents.capturePage();
  writeFileSync(out, image.resize({ width: 1024, height: 1024 }).toPNG());
  app.exit(image.isEmpty() ? 1 : 0);
});
