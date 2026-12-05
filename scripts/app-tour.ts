/**
 * Records a walk through the real app as a video.
 *
 *   npm run app:tour [-- <output.mp4>]
 *
 * Starts the Mac app as the self-check does (the window is not put on
 * screen), with a scratch settings folder, session store, knowledge base and
 * project, and lets `src/app/tour.ts` drive it with the real Pi. The pictures
 * it takes of the window are joined into a video with ffmpeg, three times as
 * fast as it happened: most of a real run is waiting for the model.
 *
 * The model is called. Narration needs PI_DESK_KOKORO_PYTHON (see the README).
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import electronBinary from "electron";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-desk-tour-")));
const project = join(dir, "feed-reader");
mkdirSync(join(project, "src"), { recursive: true });
writeFileSync(join(project, "AGENTS.md"), "# Feed reader\n\nA small reader that saves articles. Saves go through `src/queue.ts`.\n");
writeFileSync(join(project, "src", "queue.ts"), "/** Saves waiting to be sent. Kept in memory only. */\nconst queue: string[] = [];\n\nexport function enqueue(articleId: string): void {\n  queue.push(articleId);\n}\n\nexport function pending(): readonly string[] {\n  return queue;\n}\n");
writeFileSync(join(project, "src", "sync.ts"), 'import { enqueue } from "./queue.ts";\n\n/** Save an article. Offline, the save waits in the queue. Nothing replays the queue yet. */\nexport async function save(articleId: string, online: boolean): Promise<"sent" | "queued"> {\n  if (!online) {\n    enqueue(articleId);\n    return "queued";\n  }\n  await fetch(`/api/save/${articleId}`, { method: "POST" });\n  return "sent";\n}\n');
// As a real project has: it tells the language server which files belong together, so "references" finds callers in files not yet opened.
writeFileSync(join(project, "tsconfig.json"), `${JSON.stringify({ compilerOptions: { target: "es2022", module: "esnext", moduleResolution: "bundler", allowImportingTsExtensions: true, noEmit: true, strict: true, lib: ["es2022", "dom"] }, include: ["src"] }, null, 2)}\n`);
const git = (...args: string[]) => execFileSync("git", ["-C", project, "-c", "user.name=Tour", "-c", "user.email=tour", "-c", "commit.gpgsign=false", ...args], { stdio: "pipe" });
git("init", "-q", "-b", "main");
git("add", "-A");
git("commit", "-q", "-m", "first");
mkdirSync(join(dir, "kb", "projects", "feed-reader"), { recursive: true });
writeFileSync(join(dir, "kb", "projects", "feed-reader", "CONTEXT.md"), "# Context\n\nA feed reader. Saves must survive being offline.\n");

const main = fileURLToPath(new URL("../src/app/main.ts", import.meta.url));
const output = resolve(process.argv[2] ?? join(dir, "pi-desk-tour.mp4"));
console.log(`Recording in ${dir}\n(the log is ${join(dir, "tour.log")})`);

const child = spawn(electronBinary as unknown as string, [main, "--project", project, "--node", process.execPath, "--self-check", join(dir, "report.json")], {
  cwd: dir,
  env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined, PI_DESK_TOUR_DIR: dir, PI_CODING_AGENT_SESSION_DIR: join(dir, "sessions"), PI_DESK_STATE_DIR: join(dir, "state"), PI_DESK_KB_DIR: join(dir, "kb") },
  stdio: ["ignore", "inherit", "inherit"],
});
const timer = setTimeout(() => child.kill("SIGKILL"), 30 * 60_000);
const code = await new Promise<number | null>((done) => child.on("exit", done));
clearTimeout(timer);

let log = "";
try {
  log = readFileSync(join(dir, "tour.log"), "utf8");
} catch {
  // no log: the app did not get as far as the tour
}
console.log(log.trim().split("\n").slice(-4).join("\n"));
const frames = join(dir, "frames");
const ffmpeg = (...args: string[]) => execFileSync("ffmpeg", ["-y", "-v", "error", ...args]);
const python = process.env["PI_DESK_KOKORO_PYTHON"];
let captions: Array<{ frame: number; text: string; say: string }> = [];
try {
  captions = JSON.parse(readFileSync(join(dir, "captions.json"), "utf8")) as typeof captions;
} catch {
  // no captions: a silent video at one speed
}

if (python && captions.length > 1) {
  // With narration. Each caption is one stretch of the video. Its line is spoken with Kokoro (am_fenrir, the
  // one voice Pi Desk uses), and the stretch is shown at whatever speed makes it last as long as the line,
  // or a little longer where there is more to watch. So the voice and the picture cannot drift apart.
  const parts = join(dir, "parts");
  mkdirSync(parts, { recursive: true });
  const stretches = captions.slice(0, -1).map((c, i) => ({ ...c, id: `c${String(i).padStart(2, "0")}`, count: (captions[i + 1]?.frame ?? c.frame) - c.frame })).filter((c) => c.count > 0);
  const jobs = stretches.filter((c) => c.say !== "").map((c) => ({ id: c.id, text: c.say, out: join(parts, `${c.id}.raw.wav`) }));
  writeFileSync(join(parts, "jobs.json"), JSON.stringify(jobs));
  const report = execFileSync(python, ["-I", fileURLToPath(new URL("../src/server/explainer/kokoro_tts.py", import.meta.url)), join(parts, "jobs.json"), "am_fenrir", "1"], { encoding: "utf8", env: { ...process.env, HF_HUB_OFFLINE: "1" }, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 });
  const seconds = new Map<string, number>();
  for (const line of report.split("\n")) {
    try {
      const said = JSON.parse(line) as { id: string; seconds: number };
      seconds.set(said.id, said.seconds);
    } catch {
      // a line of the model's own output
    }
  }
  const list: string[] = [];
  for (const c of stretches) {
    const line = seconds.get(c.id) ?? 0;
    const real = c.count * 0.25; // how long it really took
    // As long as the line and a breath; up to five seconds more where there is that much to see; never slower than it happened.
    const length = Math.min(Math.max(line + 0.6, Math.min(real / 3, line + 5.6)), Math.max(real, line + 0.6));
    const video = join(parts, `${c.id}.mp4`);
    const sound = line > 0 ? ["-i", join(parts, `${c.id}.raw.wav`)] : ["-f", "lavfi", "-i", "anullsrc=r=24000:cl=mono"];
    ffmpeg("-framerate", String(c.count / length), "-start_number", String(c.frame), "-i", join(frames, "f%05d.jpg"), ...sound, "-frames:v", String(Math.max(1, Math.round(length * 30))), "-vf", "fps=30,scale=1440:-2", "-af", "adelay=250:all=1,apad", "-t", length.toFixed(3), "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "22", "-c:a", "aac", "-ar", "44100", "-ac", "2", video);
    list.push(`file '${video}'`);
  }
  writeFileSync(join(parts, "list.txt"), `${list.join("\n")}\n`);
  ffmpeg("-f", "concat", "-safe", "0", "-i", join(parts, "list.txt"), "-c", "copy", "-movflags", "+faststart", output);
  console.log("Narrated with Kokoro (am_fenrir).");
} else {
  if (!python) console.log("No narration: set PI_DESK_KOKORO_PYTHON to a Python that has Kokoro. No other voice is used.");
  // 4 pictures a second were taken; 12 a second are shown.
  ffmpeg("-framerate", "12", "-i", join(frames, "f%05d.jpg"), "-vf", "scale=1440:-2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "23", "-movflags", "+faststart", output);
}
console.log(`${code === 0 ? "Tour finished" : "Tour did NOT finish (see the log)"}: ${output}`);
process.exitCode = code === 0 ? 0 : 1;
