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
// 4 pictures a second were taken; 12 a second are shown.
execFileSync("ffmpeg", ["-y", "-v", "error", "-framerate", "12", "-i", join(dir, "frames", "f%05d.jpg"), "-vf", "scale=1440:-2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "23", "-movflags", "+faststart", output]);
console.log(`${code === 0 ? "Tour finished" : "Tour did NOT finish (see the log)"}: ${output}`);
process.exitCode = code === 0 ? 0 : 1;
