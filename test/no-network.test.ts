/**
 * "Nothing goes back from the app": the parts of that promise that can be
 * tested without the app running. The app's self-check and
 * `npm run check:network` test the rest against the real thing.
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { judge } from "../scripts/network-check.ts";
import { CodeIntel, locateTypeScript, settingsFor } from "../src/server/reader/code-intel.ts";
import { NO_NETWORK_PROFILE, SANDBOX_EXEC, withoutNetwork } from "../src/server/reader/no-network.ts";
import { ReaderService } from "../src/server/reader/reader-service.ts";
import { buildPiLaunch } from "../src/server/pi-launch.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx|js)$/.test(entry.name) ? [path] : [];
  });
}

describe("the app's own code and the network", () => {
  /** Everything in JavaScript that can open a connection, start a listener, or hand a URL to something that will. */
  const NETWORK_API =
    /\bfetch\(|new WebSocket\(|XMLHttpRequest|sendBeacon|new EventSource|from "node:(?:http|https|http2|net|tls|dns|dgram)"|import\("node:(?:http|https|net)|crashReporter|autoUpdater|openExternal|\bnet\.(?:request|resolveHost)\(|navigator\.connection/;

  it("uses a network API in exactly these places, each for a stated reason", () => {
    const used = new Map<string, number>();
    for (const file of [...sourceFiles("src"), ...sourceFiles("bin")]) {
      const count = readFileSync(join(root, file), "utf8").split("\n").filter((line) => NETWORK_API.test(line)).length;
      if (count > 0) used.set(file, count);
    }
    // Adding a file here is a decision to let the app talk to something. Say why, in the comment.
    expect([...used.keys()].sort()).toEqual([
      "src/app/main.ts", // a web link the user clicked in a reply, handed to their own browser
      "src/app/self-check.ts", // tries to reach other addresses and must fail; reaches our own server
      "src/client/net/connection.ts", // one WebSocket, to the server the page came from
      "src/client/net/prefs.ts", // the view settings, read from and saved to the server the page came from (a path, never an address)
      "src/client/net/upload.ts", // an attached image, sent to the server the page came from (a path, never an address)
      "src/pi-extension/web-search.ts", // web_search, inside Pi: a query to Brave Search, only when the user configured a key and Pi called the tool
      "src/server/web-server.ts", // the local server itself, bound to 127.0.0.1
    ]);
  });

  it("names no web address but this machine's, and the two used to prove others are unreachable", () => {
    const addresses = new Set<string>();
    for (const file of [...sourceFiles("src"), ...sourceFiles("bin")]) {
      for (const match of readFileSync(join(root, file), "utf8").matchAll(/(?:https?|wss?):\/\/([A-Za-z0-9.\-[\]:]+)/g)) addresses.add(match[1] ?? "");
    }
    // Drop a port (or the colon before a computed one), then anything that is this machine or a placeholder.
    const hosts = new Set([...addresses].map((host) => host.replace(/:\d*$/, "")));
    const elsewhere = [...hosts].filter((host) => !["", "127.0.0.1", "localhost", "x"].includes(host));
    // 203.0.113.9 and example.com only in the self-check, as targets that must be refused; Brave's API only in web_search.
    expect(elsewhere.sort()).toEqual(["203.0.113.9", "api.search.brave.com", "example.com"]);
  });

  it("starts Pi with its own start-up requests switched off; its extensions and MCP servers load as in the terminal", () => {
    const launch = buildPiLaunch({ ephemeral: true });
    expect(launch.env["PI_OFFLINE"]).toBe("1"); // no version check, no model-catalogue refresh
    expect(launch.args).not.toContain("--no-extensions");
    expect(launch.args).not.toContain("--no-mcp");
  });
});

describe("the language server has no network access", () => {
  it("is asked not to download type packages, in both spellings of the setting", () => {
    for (const section of ["js/ts", "typescript", "javascript"]) {
      expect(settingsFor({ section })).toEqual({ tsserver: { automaticTypeAcquisition: { enabled: false } }, disableAutomaticTypeAcquisition: true });
    }
    expect(settingsFor({ section: "editor" })).toBeNull();
    expect(settingsFor(null)).toBeNull();
  });

  it("is started inside the operating system's sandbox on a Mac", () => {
    expect(withoutNetwork("/x/tsc", ["--lsp", "--stdio"], "darwin")).toEqual({
      command: SANDBOX_EXEC,
      args: ["-p", NO_NETWORK_PROFILE, "/x/tsc", "--lsp", "--stdio"],
      networkBlocked: true,
    });
    expect(NO_NETWORK_PROFILE).toBe("(version 1)(allow default)(deny network*)");
    // Elsewhere there is no such tool to rely on; the launch says so instead of pretending.
    expect(withoutNetwork("/x/tsc", ["--lsp"], "linux")).toEqual({ command: "/x/tsc", args: ["--lsp"], networkBlocked: false });
  });

  it.runIf(process.platform === "darwin")("the sandbox really refuses a connection, even to this machine", async () => {
    // A listener on this machine stands in for "the internet": the test itself sends nothing anywhere.
    const server = createServer((socket) => socket.end("hello"));
    const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
    const connect = `require("node:net").connect(${port}, "127.0.0.1").on("data", (d) => { process.stdout.write(d); process.exit(0); }).on("error", (e) => { process.stdout.write("refused: " + e.code); process.exit(0); });`;
    // Asynchronously: the listener above lives in this process and must be free to answer.
    const run = (command: string, args: string[]) =>
      new Promise<string>((resolve) => {
        const child = spawn(command, args, { stdio: ["ignore", "pipe", "ignore"] });
        let out = "";
        child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
        child.on("exit", () => resolve(out));
      });
    try {
      expect(await run(process.execPath, ["-e", connect])).toBe("hello");
      const boxed = withoutNetwork(process.execPath, ["-e", connect]);
      expect(await run(boxed.command, boxed.args)).toMatch(/^refused: E(PERM|ACCES)/);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }, 20_000);

  it.runIf(process.platform === "darwin")("still answers navigation questions from inside the sandbox", async () => {
    const project = join(realpathSync(mkdtempSync(join(tmpdir(), "pi-desk-offline-"))), "project");
    mkdirSync(join(project, "src"), { recursive: true });
    // A JavaScript file that requires a package with no types: the case in which the server would go and fetch them.
    const text = 'const express = require("express");\nfunction start() {\n  return express();\n}\n';
    writeFileSync(join(project, "src/app.js"), text);
    writeFileSync(join(project, "package.json"), '{"dependencies":{"express":"*"}}');
    const launch = withoutNetwork(locateTypeScript().command, ["--lsp", "--stdio"]);
    const intel = new CodeIntel({ projectDir: project, command: launch.command, args: launch.args });
    try {
      const outline = await intel.outline(join(project, "src/app.js"), text);
      expect(outline.map((o) => o.name)).toContain("start");
    } finally {
      await intel.stop();
    }
  }, 30_000);

  it("is what the app uses: the reader's service reports the language server as offline on a Mac", async () => {
    const reader = new ReaderService(root);
    expect(reader.languageServerOffline).toBe(process.platform === "darwin");
    await reader.stop();
  });
});

describe("judging a socket (the runtime network check)", () => {
  it("accepts connections and listeners on this machine", () => {
    expect(judge("127.0.0.1:51234->127.0.0.1:51599")).toBe("loopback");
    expect(judge("127.0.0.1:51599")).toBe("loopback");
    expect(judge("[::1]:51234->[::1]:51599")).toBe("loopback");
  });
  it("rejects a connection to anywhere else, and a listener other machines could reach", () => {
    expect(judge("192.168.1.20:51234->203.0.113.9:443")).toBe("outside");
    expect(judge("[fe80::1]:51234->[2001:db8::1]:443")).toBe("outside");
    expect(judge("*:8080")).toBe("listening-on-all");
    expect(judge("192.168.1.20:8080")).toBe("outside");
  });
});
