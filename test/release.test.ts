/**
 * Publishing: which version the next build gets, and which packages the
 * downloadable app carries.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RUNTIME_PACKAGES, packageClosure } from "../scripts/make-release.ts";
import { isVersion, nextVersion } from "../scripts/next-version.ts";

describe("the next version to publish", () => {
  it("counts up from the last release of the line package.json names", () => {
    expect(nextVersion("3.1.4", ["v3.1.4"])).toBe("3.1.5");
    expect(nextVersion("3.1.4", ["v3.1.4", "v3.1.5", "v3.1.6"])).toBe("3.1.7");
    expect(nextVersion("3.1.4", ["v3.1.9", "v3.1.10", "v3.1.4"])).toBe("3.1.11"); // by number, not by spelling
  });

  it("publishes the version in package.json itself when it has not been released", () => {
    expect(nextVersion("3.1.4", [])).toBe("3.1.4");
    expect(nextVersion("3.2.0", ["v3.1.4", "v3.1.5"])).toBe("3.2.0"); // a new line starts where you set it
    expect(nextVersion("3.2.0", ["v3.1.9", "v3.2.0"])).toBe("3.2.1");
    expect(nextVersion("3.1.8", ["v3.1.4", "v3.1.5"])).toBe("3.1.8");
  });

  it("ignores tags that are not releases of this line", () => {
    expect(nextVersion("3.1.4", ["v3.1.4", "v3.0.9", "build-12", "v3.1.5-beta", "v4.0.0-rc", "3.1.9", ""])).toBe("3.1.5");
  });

  it("never goes back below a line that is already released", () => {
    // package.json says 3.1.4 again (a revert of the bump) after v3.2.0 and v3.2.1 went out.
    expect(nextVersion("3.1.4", ["v3.1.4", "v3.1.5", "v3.2.0", "v3.2.1"])).toBe("3.2.2");
    expect(nextVersion("3.1.4", ["v3.1.4", "v4.0.0"])).toBe("4.0.1");
    expect(nextVersion("3.9.0", ["v3.10.2"])).toBe("3.10.3"); // by number, not by spelling
  });

  it("refuses a version that is not three numbers", () => {
    expect(() => nextVersion("3.1", [])).toThrow(/three numbers/);
    expect(isVersion("3.1.5")).toBe(true);
    expect(isVersion("3.1.5+build.2")).toBe(false);
  });
});

describe("the packages the downloadable app carries", () => {
  it("are the run-time ones and everything they need, each installed", () => {
    const packages = packageClosure(RUNTIME_PACKAGES);
    const names = packages.map((dir) => dir.split("/node_modules/").at(-1));
    for (const needed of ["@earendil-works/pi-coding-agent", "ws", "typebox"]) expect(names).toContain(needed);
    // The browser UI's packages are compiled into dist/client and stay out.
    for (const left of ["react", "react-dom", "monaco-editor", "vite", "electron"]) expect(names).not.toContain(left);
    for (const dir of packages) expect(existsSync(join(dir, "package.json"))).toBe(true);
  });

  it("says which package is missing", () => {
    expect(() => packageClosure(["no-such-package-here"])).toThrow(/no-such-package-here.*not installed/);
  });
});
