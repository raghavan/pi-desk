/**
 * Builds the Pi Desk app that other people install: one that carries its own
 * code, rather than pointing at this repository like `npm run app:build` does.
 *
 *   npm run app:release
 *
 * Writes to `dist/release/`:
 *   Pi Desk.app                 the app itself
 *   Pi-Desk-mac-<arch>.dmg      what people download: drag the app to Applications
 *   Pi-Desk-mac-<arch>.zip      the same app, zipped (for a later in-app updater)
 *
 * The file names carry no version on purpose. A GitHub release link of the
 * form `releases/latest/download/Pi-Desk-mac-arm64.dmg` then always gives
 * the newest build, so the link you share never changes.
 *
 * `PI_DESK_BUILD=<number>` (the release workflow sets it) is the build number:
 * Pi Desk → About then shows "Version 0.1.0 (42)", so people can tell which
 * build they have. Without it the build number is the version.
 *
 * What goes inside `Contents/Resources/app`:
 *   src/ (all but the browser UI's sources), dist/client (the built UI),
 *   assets/icon.png, and the packages the server and Pi load at run time.
 * The browser UI's own packages (React, Monaco, …) are already compiled into
 * dist/client, so they are left out. Node runs the TypeScript directly, as it
 * does in the repository: Electron's Node strips the types. (It will not do
 * that for files inside `node_modules`, which is why our code sits beside it.)
 *
 * Signing. Without settings the app is signed "ad hoc", like the local build:
 * it runs, but macOS warns the first time it is opened from a download (see
 * the README). With a Developer ID certificate in the keychain:
 *   PI_DESK_SIGN_IDENTITY="Developer ID Application: Name (TEAMID)"
 * it is signed with that identity and the hardened runtime, and with
 *   APPLE_ID, APPLE_TEAM_ID, APPLE_APP_PASSWORD   (an app-specific password)
 * the disk image is also sent to Apple for notarization and stapled.
 */
import { spawnSync } from "node:child_process";
import { closeSync, cpSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { electronAppSource, makeIcon, run } from "./make-mac-app.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const RELEASE_DIR = join(root, "dist", "release");
export const RELEASE_APP = join(RELEASE_DIR, "Pi Desk.app");
/** The bundle identifier of the released app. Keep it: macOS ties the permissions people grant to it. */
export const BUNDLE_ID = "io.github.raghavan.pi-desk"; // pii-ok: named after the public repository

/** Packages loaded at run time by the server, Pi and the permission gate. Everything they depend on comes along. */
export const RUNTIME_PACKAGES = ["@earendil-works/pi-coding-agent", "ws", "typebox", `@typescript/typescript-${process.platform}-${process.arch}`];
/** Our sources that run in the app. `src/client` is compiled into `dist/client` and not needed as source. */
const SOURCE_DIRS = ["app", "server", "shared", "pi-extension", "demo"];

interface Manifest {
  name: string;
  version: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

/**
 * Every installed package folder the `roots` need, found the way Node finds
 * them: for each dependency, the nearest `node_modules/<name>` going up from
 * the package that asks. Optional dependencies that are not installed (the
 * native builds for other platforms) are skipped; a missing required one is an
 * error, since the app would fail on it later.
 */
export function packageClosure(roots: readonly string[], from: string = root): string[] {
  const found = new Set<string>();
  const visit = (name: string, requester: string, optional: boolean): void => {
    const dir = locate(name, requester);
    if (dir === null) {
      if (optional) return;
      throw new Error(`Package ${name} (needed by ${relative(from, requester) || "Pi Desk"}) is not installed. Run "npm install".`);
    }
    if (found.has(dir)) return;
    found.add(dir);
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Manifest;
    for (const dep of Object.keys(manifest.dependencies ?? {})) visit(dep, dir, false);
    for (const dep of Object.keys(manifest.optionalDependencies ?? {})) visit(dep, dir, true);
  };
  for (const name of roots) visit(name, from, false);
  return [...found].sort();
}

function locate(name: string, requester: string): string | null {
  let dir = requester;
  for (;;) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Is this file a Mach-O binary (an executable or library macOS must find signed)? */
function isMachO(file: string): boolean {
  const fd = openSync(file, "r");
  try {
    const head = Buffer.alloc(4);
    if (readSync(fd, head, 0, 4, 0) < 4) return false;
    const magic = head.readUInt32BE(0);
    return [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe].includes(magic);
  } finally {
    closeSync(fd);
  }
}

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) out.push(...filesUnder(path));
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

/** Nested bundles (helpers, frameworks), deepest first: macOS wants the inside signed before the outside. */
function nestedBundles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const path = join(dir, entry.name);
    out.push(...nestedBundles(path));
    if (/\.(app|framework)$/.test(entry.name)) out.push(path);
  }
  return out;
}

function sign(app: string): void {
  const identity = process.env["PI_DESK_SIGN_IDENTITY"];
  if (!identity) {
    run("codesign", ["--force", "--deep", "--sign", "-", app]);
    return;
  }
  const entitlements = join(root, "assets", "entitlements.mac.plist");
  const withIdentity = (path: string) => run("codesign", ["--force", "--timestamp", "--options", "runtime", "--entitlements", entitlements, "--sign", identity, path]);
  // Loose binaries first (Pi's native modules, TypeScript's language server, Electron's own libraries),
  // then each nested bundle, then the app.
  const contents = join(app, "Contents");
  for (const file of filesUnder(contents)) if (isMachO(file) && !file.includes(`.app${sep}Contents${sep}MacOS${sep}`) && !/\.framework\/Versions\/[^/]+\/[^/]+$/.test(file)) withIdentity(file);
  for (const bundle of nestedBundles(contents)) withIdentity(bundle);
  withIdentity(app);
  run("codesign", ["--verify", "--deep", "--strict", app]);
}

function notarize(file: string): boolean {
  const appleId = process.env["APPLE_ID"];
  const team = process.env["APPLE_TEAM_ID"];
  const password = process.env["APPLE_APP_PASSWORD"];
  if (!process.env["PI_DESK_SIGN_IDENTITY"] || !appleId || !team || !password) return false;
  run("xcrun", ["notarytool", "submit", file, "--apple-id", appleId, "--team-id", team, "--password", password, "--wait"]);
  run("xcrun", ["stapler", "staple", file]);
  return true;
}

export function buildRelease(): { app: string; dmg: string; zip: string; notarized: boolean } {
  if (process.platform !== "darwin") throw new Error("The Mac app can only be built on macOS.");
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Manifest;
  const arch = process.arch;
  const build = process.env["PI_DESK_BUILD"];
  if (build !== undefined && !/^[0-9]+$/.test(build)) throw new Error(`PI_DESK_BUILD must be a number, not "${build}".`);

  console.log("  Building the UI…");
  const vite = spawnSync(process.execPath, [join(root, "node_modules", "vite", "bin", "vite.js"), "build", "--logLevel", "warn"], { cwd: root, stdio: "inherit" });
  if (vite.status !== 0) throw new Error("The UI build failed (see above).");

  console.log("  Copying Electron…");
  rmSync(RELEASE_DIR, { recursive: true, force: true });
  mkdirSync(RELEASE_DIR, { recursive: true });
  // `cp -R` keeps the symlinks inside the bundle's frameworks, which a plain file copy would break.
  run("cp", ["-R", electronAppSource(), RELEASE_APP]);
  const resources = join(RELEASE_APP, "Contents", "Resources");
  rmSync(join(resources, "default_app.asar"), { force: true }); // Electron's sample app: ours replaces it
  makeIcon(resources);
  const plist = join(RELEASE_APP, "Contents", "Info.plist");
  for (const [key, value] of [
    ["CFBundleName", "Pi Desk"],
    ["CFBundleDisplayName", "Pi Desk"],
    ["CFBundleIdentifier", BUNDLE_ID],
    ["CFBundleIconFile", "pi-desk.icns"],
    ["CFBundleShortVersionString", manifest.version],
    ["CFBundleVersion", build ?? manifest.version],
  ] as const) {
    run("plutil", ["-replace", key, "-string", value, plist]);
  }

  console.log("  Copying Pi Desk…");
  const appDir = join(resources, "app");
  mkdirSync(appDir);
  writeFileSync(join(appDir, "package.json"), `${JSON.stringify({ name: "pi-desk", productName: "Pi Desk", version: build === undefined ? manifest.version : `${manifest.version}+build.${build}`, main: "main.js", type: "module" }, null, 2)}\n`);
  writeFileSync(join(appDir, "main.js"), `// Written by scripts/make-release.ts.\nawait import("./src/app/main.ts");\n`);
  for (const dir of SOURCE_DIRS) cpSync(join(root, "src", dir), join(appDir, "src", dir), { recursive: true });
  cpSync(join(root, "dist", "client"), join(appDir, "dist", "client"), { recursive: true });
  mkdirSync(join(appDir, "assets"));
  cpSync(join(root, "assets", "icon.png"), join(appDir, "assets", "icon.png"));
  const packages = packageClosure(RUNTIME_PACKAGES);
  for (const dir of packages) {
    const target = join(appDir, relative(root, dir));
    // Nested node_modules are copied with their own package, so skip them here and keep each copy to one package.
    cpSync(dir, target, { recursive: true, verbatimSymlinks: true, filter: (src) => src === dir || !relative(dir, src).split(sep).includes("node_modules") });
  }
  console.log(`  ${packages.length} packages.`);

  console.log("  Signing…");
  sign(RELEASE_APP);

  console.log("  Making the disk image…");
  const name = `Pi-Desk-mac-${arch}`;
  const staging = join(RELEASE_DIR, "dmg");
  mkdirSync(staging);
  run("cp", ["-R", RELEASE_APP, join(staging, "Pi Desk.app")]);
  symlinkSync("/Applications", join(staging, "Applications"));
  const dmg = join(RELEASE_DIR, `${name}.dmg`);
  run("hdiutil", ["create", "-volname", "Pi Desk", "-srcfolder", staging, "-fs", "HFS+", "-format", "UDZO", "-ov", dmg]);
  rmSync(staging, { recursive: true, force: true });
  const zip = join(RELEASE_DIR, `${name}.zip`);
  run("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", RELEASE_APP, zip]);

  const notarized = notarize(dmg);
  return { app: RELEASE_APP, dmg, zip, notarized };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { dmg, zip, notarized } = buildRelease();
  const size = (file: string) => `${(lstatSync(file).size / 1024 / 1024).toFixed(0)} MB`;
  console.log(`\n  Built ${relative(root, dmg)} (${size(dmg)}) and ${relative(root, zip)} (${size(zip)}).`);
  console.log(notarized ? "  Signed and notarized." : process.env["PI_DESK_SIGN_IDENTITY"] ? "  Signed, not notarized (no Apple ID settings)." : "  Signed ad hoc: macOS will ask people to confirm the first time they open it.");
}
