/**
 * Builds `dist/mac/Pi Desk.app`: a Mac app with its own name and icon.
 *
 *   npm run app:build      (the `pi-desk` command also runs this when needed)
 *
 * How: Electron ships as a complete app bundle, `Electron.app`. This copies
 * it, renames it in its `Info.plist`, gives it our icon, and adds a three-line
 * entry script that loads `src/app/main.ts` from this repository. Then it
 * signs the result "ad hoc" (a local signature with no identity, the same kind
 * Electron's own bundle carries), which macOS requires after any change.
 *
 * The app is a pointer to this folder, like the `pi-desk` command: edit the
 * source and the app runs the new code. It only needs rebuilding when Electron
 * is upgraded or the repository moves.
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import electronBinary from "electron";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const APP_PATH = join(root, "dist", "mac", "Pi Desk.app");
const STAMP = join(APP_PATH, "Contents", "Resources", "app", "built.json");

export function run(command: string, args: string[]): void {
  const result = spawnSync(command, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined } });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed:\n${result.stderr.toString() || result.stdout.toString()}`);
}

const electronVersion = () => (JSON.parse(readFileSync(join(root, "node_modules", "electron", "package.json"), "utf8")) as { version: string }).version;

/** What the existing bundle was built from, to tell whether it is still right. */
export function appIsCurrent(): boolean {
  try {
    const stamp = JSON.parse(readFileSync(STAMP, "utf8")) as { electron?: string; root?: string };
    return stamp.electron === electronVersion() && stamp.root === root;
  } catch {
    return false;
  }
}

export function makeIcon(resources: string): void {
  const png = join(root, "assets", "icon.png");
  if (!existsSync(png)) run(electronBinary as unknown as string, [join(root, "scripts", "render-icon.ts"), png]);
  // An .icns file is a set of sizes; `sips` scales the PNG and `iconutil` packs them. Both come with macOS.
  const iconset = join(mkdtempSync(join(tmpdir(), "pi-desk-icon-")), "pi-desk.iconset");
  mkdirSync(iconset);
  for (const size of [16, 32, 128, 256, 512]) {
    run("sips", ["-z", String(size), String(size), png, "--out", join(iconset, `icon_${size}x${size}.png`)]);
    run("sips", ["-z", String(size * 2), String(size * 2), png, "--out", join(iconset, `icon_${size}x${size}@2x.png`)]);
  }
  run("iconutil", ["-c", "icns", iconset, "-o", join(resources, "pi-desk.icns")]);
}

/** Electron's own `Electron.app`, which every Pi Desk app starts as a copy of. */
export function electronAppSource(): string {
  return join(dirname(electronBinary as unknown as string), "..", "..");
}

export function buildMacApp(): string {
  if (process.platform !== "darwin") throw new Error("The app bundle can only be built on macOS.");
  const source = electronAppSource();
  rmSync(APP_PATH, { recursive: true, force: true });
  mkdirSync(dirname(APP_PATH), { recursive: true });
  // `cp -R` keeps the symlinks inside the bundle's frameworks, which a plain file copy would break.
  run("cp", ["-R", source, APP_PATH]);

  const resources = join(APP_PATH, "Contents", "Resources");
  makeIcon(resources);

  const plist = join(APP_PATH, "Contents", "Info.plist");
  const version = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version;
  for (const [key, value] of [
    ["CFBundleName", "Pi Desk"],
    ["CFBundleDisplayName", "Pi Desk"],
    ["CFBundleIdentifier", "local.pi-desk"],
    ["CFBundleIconFile", "pi-desk.icns"],
    ["CFBundleShortVersionString", version],
    ["CFBundleVersion", version],
  ] as const) {
    run("plutil", ["-replace", key, "-string", value, plist]);
  }

  // Electron runs `Resources/app` if it exists. Ours only points back at the repository.
  const appDir = join(resources, "app");
  mkdirSync(appDir);
  writeFileSync(join(appDir, "package.json"), `${JSON.stringify({ name: "pi-desk", productName: "Pi Desk", version, main: "main.js", type: "module" }, null, 2)}\n`);
  writeFileSync(join(appDir, "main.js"), `// Written by scripts/make-mac-app.ts. The app's code is in the repository.\nawait import(${JSON.stringify(pathToFileURL(join(root, "src", "app", "main.ts")).href)});\n`);
  writeFileSync(STAMP, `${JSON.stringify({ electron: electronVersion(), root }, null, 2)}\n`);

  run("codesign", ["--force", "--deep", "--sign", "-", APP_PATH]);
  return APP_PATH;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(`Built ${buildMacApp()}`);
}
