import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { initialReaderState, readerReducer, MAX_HISTORY } from "../src/client/state/reader-reducer.ts";
import type { ReaderAction, ReaderState } from "../src/client/state/reader-reducer.ts";
import { cardFile, joinPath, outputLineLink, parseOpenHash } from "../src/client/view-model/links.ts";
import { chipLabel, outlineChips } from "../src/client/view-model/outline.ts";
import { CodeIntel, CodeIntelError, isNavigable, locateTypeScript } from "../src/server/reader/code-intel.ts";
import { FileError, FileService, MAX_FILE_BYTES } from "../src/server/reader/file-service.ts";
import { createLspFramer, encodeLspMessage } from "../src/server/reader/lsp-framing.ts";
import { ReaderService } from "../src/server/reader/reader-service.ts";
import { parseClientMsg } from "../src/shared/protocol.ts";
import { parseQuery } from "../src/shared/queries.ts";

/**
 * A small real project:
 *   src/greet.ts   declares DEFAULT, greet(), class Greeter { hello() }
 *   src/main.ts    imports and calls greet
 *   notes.md, data.bin, big.txt, link-out -> ../outside
 */
let base: string;
let project: string;
const GREET = `/** Says hello. */
export const DEFAULT = "world";
export function greet(name: string = DEFAULT): string {
  return \`Hello, \${name}!\`;
}
export class Greeter {
  constructor(private readonly who: string) {}
  hello(): string {
    const local = greet(this.who);
    return local;
  }
}
`;
const MAIN = `import { greet, Greeter } from "./greet.ts";

console.log(greet("Pi"));
console.log(new Greeter("you").hello());
`;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "pi-desk-reader-")));
  project = join(base, "project");
  mkdirSync(join(project, "src"), { recursive: true });
  mkdirSync(join(base, "outside"));
  writeFileSync(join(project, "src/greet.ts"), GREET);
  writeFileSync(join(project, "src/main.ts"), MAIN);
  writeFileSync(join(project, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, module: "preserve", allowImportingTsExtensions: true, noEmit: true }, include: ["src"] }));
  writeFileSync(join(project, "notes.md"), "# Notes\n");
  writeFileSync(join(project, "data.bin"), Buffer.from([1, 2, 0, 3]));
  writeFileSync(join(project, "big.txt"), "x".repeat(MAX_FILE_BYTES + 1));
  writeFileSync(join(base, "outside/secret.txt"), "secret");
  symlinkSync(join(base, "outside"), join(project, "link-out"));
});

// ---- server: files ------------------------------------------------------------

describe("FileService", () => {
  const files = () => new FileService(project, [locateTypeScript().libDir]);

  it("reads a project file by relative or absolute path and says where it really is", () => {
    const expected = { path: join(project, "src/greet.ts"), displayPath: "src/greet.ts", text: GREET };
    expect(files().read("src/greet.ts")).toEqual(expected);
    expect(files().read(join(project, "src/greet.ts"))).toEqual(expected);
  });

  it("refuses anything outside the project, by the same rule as the permission gate", () => {
    for (const path of ["/etc/hosts", "../outside/secret.txt", "link-out/secret.txt", "~/.ssh/id_rsa", "file:///etc/hosts"]) {
      expect(() => files().read(path), path).toThrow(FileError);
      expect(() => files().read(path), path).toThrow(/outside the project folder/);
    }
  });

  it("makes one read-only exception: TypeScript's own library declarations", () => {
    const lib = join(locateTypeScript().libDir, "lib.es5.d.ts");
    const read = files().read(lib);
    expect(read.text).toContain("interface Array<T>");
    expect(read.displayPath).toBe(read.path); // shown in full: it is not part of the project
    // The exception is that folder, not its neighbours.
    expect(() => files().read(join(locateTypeScript().libDir, "..", "package.json"))).toThrow(FileError);
  });

  it("refuses folders, missing files, binary files and very large files, each with a plain reason", () => {
    expect(() => files().read("src")).toThrow(/is a folder/);
    expect(() => files().read("src/nope.ts")).toThrow(/does not exist/);
    expect(() => files().read("data.bin")).toThrow(/not a text file/);
    expect(() => files().read("big.txt")).toThrow(/too large/);
  });
});

// ---- server: LSP framing --------------------------------------------------------

describe("LSP framing", () => {
  const collect = () => {
    const messages: unknown[] = [];
    const errors: string[] = [];
    return { messages, errors, framer: createLspFramer({ onMessage: (m) => messages.push(m), onError: (e) => errors.push(e) }) };
  };

  it("round-trips a message, counting the length in bytes rather than characters", () => {
    const { messages, framer } = collect();
    const message = { jsonrpc: "2.0", id: 1, result: "héllo – 世界" };
    const encoded = encodeLspMessage(message);
    expect(encoded.toString("utf8")).toMatch(/^Content-Length: (\d+)\r\n\r\n/);
    expect(Number(/Content-Length: (\d+)/.exec(encoded.toString("utf8"))![1])).toBe(Buffer.byteLength(JSON.stringify(message)));
    framer.push(encoded);
    expect(messages).toEqual([message]);
  });

  it("reassembles messages split anywhere, including inside a multi-byte character, and several per chunk", () => {
    const { messages, framer } = collect();
    const stream = Buffer.concat([encodeLspMessage({ a: "世界" }), encodeLspMessage({ b: 2 }), encodeLspMessage({ c: [3] })]);
    for (let i = 0; i < stream.length; i += 3) framer.push(stream.subarray(i, i + 3));
    expect(messages).toEqual([{ a: "世界" }, { b: 2 }, { c: [3] }]);
    const whole = collect();
    whole.framer.push(stream);
    expect(whole.messages).toHaveLength(3);
  });

  it("accepts other headers and any letter case", () => {
    const { messages, framer } = collect();
    framer.push(Buffer.from('content-type: application/vscode-jsonrpc; charset=utf-8\r\nCONTENT-LENGTH: 7\r\n\r\n{"a":1}'));
    expect(messages).toEqual([{ a: 1 }]);
  });

  it("reports a bad message and carries on with the next", () => {
    const { messages, errors, framer } = collect();
    framer.push(Buffer.from("Content-Length: 5\r\n\r\nnope!"));
    framer.push(Buffer.from("X-Other: 1\r\n\r\n"));
    framer.push(encodeLspMessage({ ok: true }));
    expect(messages).toEqual([{ ok: true }]);
    expect(errors).toEqual(["message body is not JSON", "message header has no Content-Length"]);
  });
});

// ---- server: the language server, for real ----------------------------------------

describe("CodeIntel, against the real TypeScript language server", () => {
  let intel: CodeIntel;
  const greetPath = () => join(project, "src/greet.ts");
  const mainPath = () => join(project, "src/main.ts");
  beforeAll(() => {
    intel = new CodeIntel({ projectDir: project, command: locateTypeScript().command });
  });
  afterAll(() => intel.stop());

  it("knows which files it can navigate", () => {
    for (const name of ["a.ts", "a.tsx", "a.js", "a.jsx", "a.mts", "A.TS"]) expect(isNavigable(name), name).toBe(true);
    for (const name of ["a.md", "a.swift", "a.py", "a.json", "Makefile", "a.ts.bak"]) expect(isNavigable(name), name).toBe(false);
  });

  it("starts only when first asked, and outlines a file with nesting", async () => {
    expect(intel.starts).toBe(0);
    const outline = await intel.outline(greetPath(), GREET);
    expect(intel.starts).toBe(1);
    expect(outline.filter((o) => o.depth === 0).map((o) => `${o.kind} ${o.name} @${o.line}`)).toEqual(["variable DEFAULT @2", "function greet @3", "class Greeter @6"]);
    expect(outline.find((o) => o.name === "hello")).toMatchObject({ kind: "method", depth: 1, line: 8 });
  }, 30_000);

  it("finds a definition in another file, with 1-based line and column", async () => {
    // `greet` in `console.log(greet("Pi"))`: line 3, column 13.
    const found = await intel.definition(mainPath(), MAIN, { line: 3, column: 13 });
    expect(found).toEqual([{ path: greetPath(), line: 3, column: 17, endLine: 3, endColumn: 22 }]);
    // One column to the left is the "(" before it: a conversion that is off by one would still say `greet`.
    const before = await intel.definition(mainPath(), MAIN, { line: 3, column: 12 });
    expect(before.some((at) => at.path === greetPath())).toBe(false);
  }, 30_000);

  it("finds a definition in TypeScript's own library", async () => {
    // `log` in `console.log`: line 3, column 9.
    const found = await intel.definition(mainPath(), MAIN, { line: 3, column: 9 });
    expect(found.length).toBeGreaterThan(0);
    expect(found[0]!.path).toMatch(/lib\.dom\.d\.ts$|lib\..*\.d\.ts$|console\.d\.ts$/);
  }, 30_000);

  it("finds every reference across files, the declaration included", async () => {
    const found = await intel.references(greetPath(), GREET, { line: 3, column: 17 });
    expect(found.map((r) => `${r.path.slice(project.length + 1)}:${r.line}`).sort()).toEqual(["src/greet.ts:3", "src/greet.ts:9", "src/main.ts:1", "src/main.ts:3"]);
  }, 30_000);

  it("describes what is under the cursor", async () => {
    expect(await intel.hover(greetPath(), GREET, { line: 3, column: 17 })).toContain("function greet(name?: string): string");
    // Type and doc comment together (the comment in the fixture sits above DEFAULT).
    const said = await intel.hover(greetPath(), GREET, { line: 2, column: 14 });
    expect(said).toContain('const DEFAULT: "world"');
    expect(said).toContain("Says hello.");
    expect(await intel.hover(greetPath(), GREET, { line: 1, column: 1 })).toBeNull(); // nothing to say about a comment
  }, 30_000);

  it("keeps one process for all of that", () => {
    expect(intel.starts).toBe(1);
  });

  it("refuses file types it does not know, without starting anything", async () => {
    const fresh = new CodeIntel({ projectDir: project, command: locateTypeScript().command });
    await expect(fresh.outline(join(project, "notes.md"), "# Notes\n")).rejects.toThrow(/no code navigation for \.md/);
    expect(fresh.starts).toBe(0);
  });

  it("recovers when the server dies: the next question starts a new server", async () => {
    // The test starts the process itself, so that it kills exactly that one and no other
    // language server that happens to be running on this machine.
    const started: ChildProcess[] = [];
    const fragile = new CodeIntel({
      projectDir: project,
      command: locateTypeScript().command,
      spawn: (command, args, cwd) => {
        const child = spawn(command, [...args], { cwd, stdio: ["pipe", "pipe", "ignore"] });
        started.push(child);
        return child;
      },
    });
    await fragile.outline(greetPath(), GREET);
    const first = started[0]!;
    const gone = new Promise((resolve) => first.once("exit", resolve));
    first.kill("SIGKILL");
    await gone;
    const outline = await fragile.outline(greetPath(), GREET);
    expect(outline.some((o) => o.name === "greet")).toBe(true);
    expect(fragile.starts).toBe(2);
    expect(started).toHaveLength(2);
    await fragile.stop();
  }, 30_000);

  it("reports a server that cannot be started, and can be asked again", async () => {
    const broken = new CodeIntel({ projectDir: project, command: "/nonexistent/tsc" });
    await expect(broken.outline(greetPath(), GREET)).rejects.toBeInstanceOf(CodeIntelError);
    await expect(broken.outline(greetPath(), GREET)).rejects.toThrow(/could not be started|stopped/);
    expect(broken.starts).toBe(2);
  }, 30_000);
});

describe("ReaderService", () => {
  let reader: ReaderService;
  beforeAll(() => {
    reader = new ReaderService(project);
  });
  afterAll(() => reader.stop());

  it("answers a file question and says whether navigation is available", async () => {
    expect(await reader.answer({ type: "file", path: "src/main.ts" })).toEqual({ path: join(project, "src/main.ts"), displayPath: "src/main.ts", text: MAIN, navigable: true });
    expect(await reader.answer({ type: "file", path: "notes.md" })).toMatchObject({ navigable: false });
  });

  it("adds the line of code to each reference", async () => {
    const hits = await reader.answer({ type: "references", path: "src/greet.ts", line: 3, column: 17 });
    expect(hits.find((h) => h.displayPath === "src/main.ts" && h.line === 3)).toMatchObject({ preview: 'console.log(greet("Pi"));' });
    expect(hits.find((h) => h.displayPath === "src/greet.ts" && h.line === 9)).toMatchObject({ preview: "const local = greet(this.who);" });
  }, 30_000);

  it("applies the file rule before any navigation question", async () => {
    await expect(reader.answer({ type: "outline", path: "/etc/hosts" })).rejects.toThrow(/outside the project folder/);
    await expect(reader.answer({ type: "definition", path: "link-out/secret.txt", line: 1, column: 1 })).rejects.toThrow(FileError);
  });
});

// ---- contracts ------------------------------------------------------------------

describe("parseQuery", () => {
  it("accepts the five questions and drops extra fields", () => {
    expect(parseQuery({ type: "file", path: "a.ts", extra: 1 })).toEqual({ type: "file", path: "a.ts" });
    expect(parseQuery({ type: "outline", path: "a.ts" })).toEqual({ type: "outline", path: "a.ts" });
    for (const type of ["definition", "references", "hover"]) {
      expect(parseQuery({ type, path: "a.ts", line: 3, column: 7, command: "rm" })).toEqual({ type, path: "a.ts", line: 3, column: 7 });
    }
  });

  it("rejects anything else", () => {
    const bad = [null, "file", [], {}, { type: "file" }, { type: "file", path: "" }, { type: "file", path: 7 }, { type: "run", path: "a" }, { type: "file", path: "x".repeat(5000) },
      { type: "hover", path: "a" }, { type: "hover", path: "a", line: 0, column: 1 }, { type: "hover", path: "a", line: 1.5, column: 1 }, { type: "hover", path: "a", line: "1", column: 1 }];
    for (const value of bad) expect(parseQuery(value), JSON.stringify(value)).toBeNull();
  });

  it("travels inside a client message", () => {
    expect(parseClientMsg('{"kind":"query","reqId":"q1","query":{"type":"definition","path":"a.ts","line":2,"column":4}}')).toEqual({
      kind: "query",
      reqId: "q1",
      query: { type: "definition", path: "a.ts", line: 2, column: 4 },
    });
    expect(parseClientMsg('{"kind":"query","reqId":"q1","query":{"type":"shell","path":"a"}}')).toBeNull();
    expect(parseClientMsg('{"kind":"query","reqId":"q1"}')).toBeNull();
  });
});

// ---- browser: reader state ----------------------------------------------------------

describe("readerReducer", () => {
  const run = (...actions: ReaderAction[]): ReaderState => actions.reduce(readerReducer, initialReaderState);
  const open = (path: string, line?: number): ReaderAction => ({ type: "open", target: { path, ...(line === undefined ? {} : { line }) } });

  it("shows one file at a time and remembers where you were", () => {
    const s = run(open("a.ts", 3), open("b.ts", 10), open("c.ts"));
    expect(s.current).toEqual({ path: "c.ts" });
    expect(s.back).toEqual([{ path: "a.ts", line: 3 }, { path: "b.ts", line: 10 }]);
    expect(s.visible).toBe(true);
  });

  it("goes back and forward like a browser, and a new visit clears forward", () => {
    let s = run(open("a.ts"), open("b.ts"), open("c.ts"), { type: "back" }, { type: "back" });
    expect(s.current).toEqual({ path: "a.ts" });
    expect(s.forward).toEqual([{ path: "c.ts" }, { path: "b.ts" }]);
    s = readerReducer(s, { type: "forward" });
    expect(s.current).toEqual({ path: "b.ts" });
    s = readerReducer(s, open("d.ts"));
    expect(s.forward).toEqual([]);
    expect(s.back).toEqual([{ path: "a.ts" }, { path: "b.ts" }]);
  });

  it("returns to the exact spot: cursor moves update the current entry without adding history", () => {
    let s = run(open("a.ts", 1), { type: "moved", line: 42, column: 7 });
    expect(s.back).toEqual([]);
    s = run(open("a.ts", 1), { type: "moved", line: 42, column: 7 }, open("b.ts"), { type: "back" });
    expect(s.current).toEqual({ path: "a.ts", line: 42, column: 7 });
  });

  it("bumps `visit` on every navigation, so the same place can be revealed again, without growing history", () => {
    const once = run(open("a.ts", 5));
    const twice = readerReducer(once, open("a.ts", 5));
    expect(twice.visit).toBe(once.visit + 1);
    expect(twice.back).toEqual([]);
  });

  it("does nothing when there is nowhere to go", () => {
    expect(readerReducer(initialReaderState, { type: "back" })).toBe(initialReaderState);
    expect(readerReducer(initialReaderState, { type: "forward" })).toBe(initialReaderState);
    expect(readerReducer(initialReaderState, { type: "toggle" })).toBe(initialReaderState);
    const s = run(open("a.ts"));
    expect(readerReducer(s, { type: "back" })).toBe(s);
    expect(readerReducer(s, { type: "moved", line: 1, column: 1 })).not.toBe(s);
    expect(readerReducer(readerReducer(s, { type: "moved", line: 1, column: 1 }), { type: "moved", line: 1, column: 1 }).current).toEqual({ path: "a.ts", line: 1, column: 1 });
  });

  it("hides and shows without losing the file or the history", () => {
    const s = run(open("a.ts"), open("b.ts"), { type: "hide" });
    expect(s).toMatchObject({ visible: false, current: { path: "b.ts" }, back: [{ path: "a.ts" }] });
    expect(readerReducer(s, { type: "toggle" }).visible).toBe(true);
  });

  it("takes the server's absolute path without treating it as a navigation", () => {
    const s = run(open("src/a.ts", 3));
    const resolved = readerReducer(s, { type: "resolved", path: "/p/src/a.ts" });
    expect(resolved).toMatchObject({ current: { path: "/p/src/a.ts", line: 3 }, back: [], visit: s.visit });
  });

  it("bounds the history", () => {
    const s = Array.from({ length: MAX_HISTORY + 50 }, (_, i) => open(`f${i}.ts`)).reduce(readerReducer, initialReaderState);
    expect(s.back).toHaveLength(MAX_HISTORY);
    expect(s.back.at(-1)).toEqual({ path: `f${MAX_HISTORY + 48}.ts` });
  });
});

// ---- browser: what is clickable -------------------------------------------------------

describe("file links in tool cards", () => {
  const CWD = "/home/me/proj";

  it("joins paths the way a shell would", () => {
    expect(joinPath(CWD, "src/a.ts")).toBe("/home/me/proj/src/a.ts");
    expect(joinPath(CWD, "./src/../a.ts")).toBe("/home/me/proj/a.ts");
    expect(joinPath(CWD, "/etc/hosts")).toBe("/etc/hosts");
    expect(joinPath(`${CWD}/src`, "a.ts")).toBe("/home/me/proj/src/a.ts");
  });

  it("links a read, edit or write card to its file, at the line a read started from", () => {
    expect(cardFile("read", { path: "src/a.ts", offset: 40, limit: 10 }, CWD)).toEqual({ path: `${CWD}/src/a.ts`, line: 40 });
    expect(cardFile("edit", { path: `${CWD}/src/a.ts`, edits: [] }, CWD)).toEqual({ path: `${CWD}/src/a.ts` });
    expect(cardFile("write", { path: "new.md", content: "" }, CWD)).toEqual({ path: `${CWD}/new.md` });
    for (const [tool, args] of [["bash", { command: "cat a.ts" }], ["ls", { path: "src" }], ["read", {}], ["read", { path: 7 }], ["read", null]] as const) {
      expect(cardFile(tool, args, CWD)).toBeNull();
    }
  });

  it("links each file in an ls listing, relative to the folder listed, and not the folders", () => {
    expect(outputLineLink("ls", { path: "src/shared" }, "protocol.ts", CWD)).toEqual({ target: { path: `${CWD}/src/shared/protocol.ts` }, start: 0, end: 11 });
    expect(outputLineLink("ls", {}, "README.md", CWD)?.target).toEqual({ path: `${CWD}/README.md` });
    expect(outputLineLink("ls", { path: "src" }, "state/", CWD)).toBeNull();
    expect(outputLineLink("ls", {}, "", CWD)).toBeNull();
    expect(outputLineLink("ls", {}, "[50 more entries]", CWD)).toBeNull();
  });

  it("links find results", () => {
    expect(outputLineLink("find", { pattern: "*.ts", path: "apps/web" }, "src/lib/db.ts", CWD)?.target).toEqual({ path: `${CWD}/apps/web/src/lib/db.ts` });
  });

  it("links a grep hit to the line, clickable on the path-and-line part only", () => {
    const line = "shared/protocol.ts:66:       const query = parseQuery(x);";
    const link = outputLineLink("grep", { pattern: "parseQuery", path: "src" }, line, CWD)!;
    expect(link.target).toEqual({ path: `${CWD}/src/shared/protocol.ts`, line: 66 });
    expect(line.slice(link.start, link.end)).toBe("shared/protocol.ts:66");
    // Context lines use "-" instead of ":".
    expect(outputLineLink("grep", { pattern: "x" }, "src/a.ts-12- before", CWD)?.target).toEqual({ path: `${CWD}/src/a.ts`, line: 12 });
    // Pointed at one file, grep prints that file's name: the link is the file itself.
    expect(outputLineLink("grep", { pattern: "x", path: "src/a.ts" }, "a.ts:3: hit", CWD)?.target).toEqual({ path: `${CWD}/src/a.ts`, line: 3 });
    expect(outputLineLink("grep", { pattern: "x" }, "no matches found", CWD)).toBeNull();
  });

  it("does not make links in output that is not a list of files", () => {
    expect(outputLineLink("bash", { command: "ls" }, "protocol.ts", CWD)).toBeNull();
    expect(outputLineLink("read", { path: "a.ts" }, "import x from './y.ts'", CWD)).toBeNull();
  });

  it("reads a place in the code from the page address", () => {
    expect(parseOpenHash("#open=src/a.ts")).toEqual({ path: "src/a.ts" });
    expect(parseOpenHash("#open=src/a.ts:12")).toEqual({ path: "src/a.ts", line: 12 });
    expect(parseOpenHash("#open=src/a.ts:12:5")).toEqual({ path: "src/a.ts", line: 12, column: 5 });
    expect(parseOpenHash("#open=%2Fhome%2Fme%2Fmy%20proj%2Fa.ts:3")).toEqual({ path: "/home/me/my proj/a.ts", line: 3 });
    for (const hash of ["", "#", "#open=", "#other=a.ts", "#open=%zz"]) expect(parseOpenHash(hash), hash).toBeNull();
  });
});

describe("outline chips", () => {
  const lines = ['import { x } from "./x.ts";', "export const A = 1;", "export function f() {", "  const local = 1;", "}", "export class C {", "  m() {}", "  field = 1;", "}"];
  const item = (name: string, kind: string, line: number, depth = 0) => ({ name, kind, line, column: 1, depth });

  it("keeps a file's own declarations and class members; drops imports, locals and fields", () => {
    const all = [item("x", "variable", 1), item("A", "variable", 2), item("f", "function", 3), item("local", "variable", 4, 1), item("C", "class", 6), item("m", "method", 7, 1), item("field", "property", 8, 1)];
    expect(outlineChips(all, lines).map(chipLabel)).toEqual(["A", "f()", "C", "m()"]);
  });
});
