/**
 * Speaks an explainer's lines, on this machine, with Kokoro.
 *
 * One voice is used and it is not configurable here: Kokoro's `am_fenrir`.
 * If Kokoro cannot be run the build fails and says why. It never falls back
 * to another voice or another engine.
 *
 * Kokoro is a Python package, so this needs a Python that has it. Pi Desk
 * does not install anything: it is told where that Python is, either by the
 * `PI_DESK_KOKORO_PYTHON` environment variable or by `"kokoroPython"` in
 * `settings.json` in Pi Desk's settings folder.
 *
 * The Python process is started with the network switched off by macOS (the
 * same guarantee the language server gets), so building narration cannot
 * fetch a model or send a line of the script anywhere: the model has to be in
 * the local cache already.
 *
 * Only lines that are new or whose text changed are spoken again.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExplainerScript } from "../shared/hub.ts";
import { isLink, readTimeline, spokenText } from "./knowledge.ts";
import type { AudioTimeline } from "./knowledge.ts";
import { withoutNetwork } from "./reader/no-network.ts";

export const NARRATION_VOICE = "am_fenrir";
const KOKORO_SCRIPT = fileURLToPath(new URL("./explainer/kokoro_tts.py", import.meta.url));
const BUILD_TIMEOUT_MS = 15 * 60_000;

/** The Python that has Kokoro, or why there is none. */
export function findKokoroPython(stateDir: string): { ok: true; python: string } | { ok: false; problem: string } {
  const candidates: string[] = [];
  const fromEnv = process.env["PI_DESK_KOKORO_PYTHON"];
  if (fromEnv) candidates.push(fromEnv);
  try {
    const settings: unknown = JSON.parse(readFileSync(join(stateDir, "settings.json"), "utf8"));
    const python = typeof settings === "object" && settings !== null ? (settings as Record<string, unknown>)["kokoroPython"] : undefined;
    if (typeof python === "string" && python !== "") candidates.push(python);
  } catch {
    // no settings file, or not JSON: nothing was configured there
  }
  for (const python of candidates) {
    try {
      if (python.startsWith("/") && statSync(python).isFile()) return { ok: true, python };
    } catch {
      // try the next
    }
  }
  return {
    ok: false,
    problem:
      candidates.length > 0
        ? `The Python named for Kokoro was not found (${candidates[0]}).`
        : 'Narration needs Kokoro. Tell Pi Desk which Python has it: set "kokoroPython" in settings.json in Pi Desk\'s settings folder.',
  };
}

export interface NarrationResult {
  /** Lines spoken in this build, and lines that already had their sound. */
  spoken: number;
  kept: number;
}

export type RunPython = (python: string, args: readonly string[], timeoutMs: number) => Promise<{ ok: boolean; stdout: string; stderr: string }>;

const runOffline: RunPython = (python, args, timeoutMs) =>
  new Promise((resolve) => {
    const launch = withoutNetwork(python, args);
    execFile(
      launch.command,
      launch.args,
      // HF_HUB_OFFLINE: the model library is told not to look online either, so it fails at once instead of waiting.
      { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", PYTHONUNBUFFERED: "1" } },
      (error, stdout, stderr) => resolve({ ok: !error, stdout: String(stdout), stderr: String(stderr) }),
    );
  });

/**
 * Speak the lines of `script` that have no current sound into
 * `<explainerDir>/audio/`. Throws with a message fit to show.
 */
export async function buildNarration(explainerDir: string, script: ExplainerScript, python: string, run: RunPython = runOffline): Promise<NarrationResult> {
  const audioDir = join(explainerDir, "audio");
  // Sound is written only into a real folder of the explainer: never through a link to somewhere else.
  if (isLink(explainerDir) || isLink(audioDir)) throw new Error("The explainer folder, or its audio folder, is a link. Narration is not written through it.");
  mkdirSync(audioDir, { recursive: true });
  const before = readTimeline(explainerDir);
  const sameVoice = before.voice === NARRATION_VOICE;
  const lines = script.scenes.flatMap((scene) => scene.beats.map((beat, index) => ({ id: `${scene.id}.${index + 1}`, text: spokenText(beat) })));
  const todo = lines.filter((line) => !(sameVoice && before.lines[line.id]?.text === line.text && existsSync(join(audioDir, `${line.id}.wav`))));
  const after: AudioTimeline = { voice: NARRATION_VOICE, lines: {} };
  for (const line of lines) {
    const had = before.lines[line.id];
    if (had && !todo.includes(line)) after.lines[line.id] = had;
  }

  if (todo.length > 0) {
    // Spoken into a scratch folder first: a build that fails half way leaves the old sound as it was.
    const scratch = mkdtempSync(join(tmpdir(), "pi-desk-narration-"));
    try {
      const jobs = todo.map((line) => ({ id: line.id, text: line.text, out: join(scratch, `${line.id}.wav`) }));
      writeFileSync(join(scratch, "jobs.json"), JSON.stringify(jobs));
      // -I: Python ignores the current folder and the user's environment for imports.
      const result = await run(python, ["-I", KOKORO_SCRIPT, join(scratch, "jobs.json"), NARRATION_VOICE, "1"], BUILD_TIMEOUT_MS);
      if (!result.ok) {
        const last = result.stderr.trim().split("\n").at(-1) ?? "";
        throw new Error(`Kokoro could not speak the lines${last ? `: ${last.slice(0, 300)}` : "."} No other voice was used.`);
      }
      const seconds = new Map<string, number>();
      for (const text of result.stdout.split("\n")) {
        try {
          const report = JSON.parse(text) as { id?: unknown; seconds?: unknown };
          if (typeof report.id === "string" && typeof report.seconds === "number") seconds.set(report.id, report.seconds);
        } catch {
          // a line of the model's own output
        }
      }
      // All lines are checked before any is put in place: a build that produced only some leaves every old sound as it was.
      for (const job of jobs) {
        const length = seconds.get(job.id);
        if (length === undefined || !(length > 0) || !existsSync(job.out)) throw new Error(`Kokoro did not produce the line ${job.id}. No other voice was used.`);
      }
      for (const job of jobs) {
        renameOrCopy(job.out, join(audioDir, `${job.id}.wav`));
        after.lines[job.id] = { seconds: seconds.get(job.id) ?? 0, text: job.text };
        // The record of what each file says is kept in step with the files, line by line.
        writeTimeline(audioDir, { voice: NARRATION_VOICE, lines: { ...Object.fromEntries(Object.entries(before.lines).filter(([id]) => !(id in after.lines))), ...after.lines } });
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
  writeTimeline(audioDir, after);
  return { spoken: todo.length, kept: lines.length - todo.length };
}

function writeTimeline(audioDir: string, timeline: AudioTimeline): void {
  const next = join(audioDir, "timeline.json.next");
  rmSync(next, { force: true }); // whatever is there, a link included, is removed, not written through
  writeFileSync(next, `${JSON.stringify(timeline, null, 1)}\n`, { flag: "wx" });
  renameSync(next, join(audioDir, "timeline.json"));
}

/** `rename` cannot cross from the temporary disk to another; copy then. */
function renameOrCopy(from: string, to: string): void {
  try {
    renameSync(from, to); // replaces a link at `to` itself, not what it points to
  } catch {
    rmSync(to, { force: true });
    writeFileSync(to, readFileSync(from), { flag: "wx" });
  }
}
