/**
 * Your own checks: small programs that say when a file is not how you want it.
 *
 * Every executable in `checks/`, beside `settings.json` in Pi Desk's settings
 * folder, is run when Pi is about to finish a prompt in which it changed files.
 * It gets those files as arguments:
 *
 *   exit 0   fine
 *   exit 1   not how you want it; what it printed goes back to Pi, which fixes it before it answers
 *   else     the check itself is broken (also: too slow, not runnable, or a crash, which prints
 *            nothing but an error). You are told; Pi is not.
 *
 * Pi goes back at most MAX_RETURNS times in a prompt, and only after new
 * changes, so a check that never passes cannot hold it. What is still wrong
 * then is shown to you. Pi's tools cannot write to that folder, and a check
 * runs without your logins, like a command nobody was asked about.
 */
import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentBeforeSettleEvent, AgentBeforeSettleEventResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PERMISSIONS_FILE_ENV } from "./permission-settings.ts";
import { normalizeLikePi } from "./policy.ts";
import { sandboxAvailable, withoutSecrets, wrapForSandbox } from "./sandbox.ts";

export const OWN_CHECKS_MESSAGE = "pi-desk:own-checks";
export const MAX_RETURNS = 2;
const TIMEOUT_MS = 10_000;
/** As much of a check's words as is passed on. */
const MAX_WORDS = 1_000;

export interface CheckReport {
  /** Not how you want it: the check's name and what it said. */
  wrong: Array<{ name: string; said: string }>;
  /** Checks that could not do their work, and why. */
  broken: Array<{ name: string; why: string }>;
}

/** The executables in `folder`, by name. None when there is no such folder. */
export function checksIn(folder: string): string[] {
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch {
    return [];
  }
  return names
    .filter((name) => !name.startsWith("."))
    .sort()
    .filter((name) => {
      try {
        accessSync(join(folder, name), constants.X_OK);
        return statSync(join(folder, name)).isFile();
      } catch {
        return false;
      }
    });
}

/** `profile`: the sandbox to run them in, or null where there is none. */
export async function runChecks(folder: string, files: readonly string[], cwd: string, options: { profile: string | null; timeoutMs?: number; signal?: AbortSignal | undefined }): Promise<CheckReport> {
  const report: CheckReport = { wrong: [], broken: [] };
  await Promise.all(
    checksIn(folder).map(async (name) => {
      const { code, output, errors, late } = await run(join(folder, name), files, cwd, options);
      if (code === 0 || options.signal?.aborted) return;
      const said = output.trim().slice(0, MAX_WORDS);
      if (late) report.broken.push({ name, why: "it took too long" });
      else if (code === 1 && said !== "") report.wrong.push({ name, said });
      else report.broken.push({ name, why: errors.trim().split("\n").at(-1) || (code === null ? "it was cut off" : `exit code ${code}, and it said nothing`) });
    }),
  );
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
  return { wrong: report.wrong.sort(byName), broken: report.broken.sort(byName) };
}

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

function run(program: string, files: readonly string[], cwd: string, { profile, timeoutMs = TIMEOUT_MS, signal }: Parameters<typeof runChecks>[3]): Promise<{ code: number | null; output: string; errors: string; late: boolean }> {
  return new Promise((done) => {
    const [command, args] = profile === null ? [program, [...files]] : ["/bin/sh", ["-c", `exec ${wrapForSandbox(["exec", program, ...files].map((part, index) => (index === 0 ? part : quote(part))).join(" "), profile)}`]];
    // A group of its own: a check that started something else ends as a whole.
    const child = spawn(command, args, { cwd, env: withoutSecrets(process.env), detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let errors = "";
    let late = false;
    child.stdout.on("data", (chunk: Buffer) => void (output.length < MAX_WORDS && (output += chunk.toString("utf8"))));
    child.stderr.on("data", (chunk: Buffer) => void (errors = (errors + chunk.toString("utf8")).slice(-MAX_WORDS)));
    const end = () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        // it ended meanwhile
      }
    };
    const timer = setTimeout(() => {
      late = true;
      end();
    }, timeoutMs);
    signal?.addEventListener("abort", end, { once: true });
    const finish = (code: number | null, more = "") => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", end);
      end(); // what it left running in the background
      done({ code, output, errors: errors + more, late });
    };
    child.once("error", (err) => finish(null, err.message));
    child.once("close", (code) => finish(code));
  });
}

export function returnText(wrong: CheckReport["wrong"]): string {
  return ["Before you answer: the user's own checks found this in the files you changed.", ...wrong.map(({ name, said }) => `${name}: ${said}`), "Fix it, then give your final answer. Leave it only where the user asked for exactly this, and say so."].join("\n");
}

/** `profileFor`: the sandbox for a thread whose folder is `cwd`. `folder`: where the checks are. */
export function registerOwnChecks(pi: Pick<ExtensionAPI, "on">, options: { profileFor: (cwd: string) => string; folder?: string; timeoutMs?: number }): void {
  const settings = process.env[PERMISSIONS_FILE_ENV];
  const folder = options.folder ?? (settings ? join(dirname(settings), "checks") : undefined);
  if (folder === undefined) return;
  // One prompt's state. A continuation asked for here is the same prompt.
  let files = new Set<string>();
  let changed = false;
  let returns = 0;
  let open: CheckReport["wrong"] = [];

  pi.on("before_agent_start", () => {
    files = new Set();
    changed = false;
    returns = 0;
    open = [];
  });

  pi.on("tool_result", (event, ctx) => {
    const path = (event.input as Record<string, unknown>)["path"];
    if ((event.toolName !== "edit" && event.toolName !== "write") || event.isError || typeof path !== "string") return undefined;
    files.add(normalizeLikePi(path, ctx.cwd, homedir())); // as Pi reads it: "@x", "~/x" and "file://…" are files too
    changed = true;
    return undefined;
  });

  pi.on("agent_before_settle", async (event: AgentBeforeSettleEvent, ctx: ExtensionContext): Promise<AgentBeforeSettleEventResult | undefined> => {
    // `continue`: the verify gate sent Pi back already; these run when it is done with that.
    if (event.outcome !== "completed" || ctx.signal?.aborted || event.continue) return undefined;
    if (changed) {
      changed = false;
      const there = [...files].filter((path) => existsSync(path));
      if (there.length === 0) return undefined;
      const report = await runChecks(folder, there, ctx.cwd, { profile: sandboxAvailable() ? options.profileFor(ctx.cwd) : null, signal: ctx.signal, ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}) });
      if (ctx.signal?.aborted) return undefined;
      for (const { name, why } of report.broken) ctx.ui.notify(`Your check "${name}" did not work: ${why}`, "warning");
      open = report.wrong;
      if (open.length > 0 && returns < MAX_RETURNS) {
        returns += 1;
        return { entries: [...event.entries, { type: "custom_message", customType: OWN_CHECKS_MESSAGE, content: returnText(open), display: false }], continue: true };
      }
    }
    for (const { name, said } of open) ctx.ui.notify(`${name}: ${said}`, "warning");
    open = [];
    return undefined;
  });
}
