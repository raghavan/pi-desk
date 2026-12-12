import type { AgentBeforeSettleEvent, AgentBeforeSettleEventResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * Verify gate: a prompt that changed code does not end before a check ran.
 *
 * It watches the tool calls that ran in a prompt. When the agent is about to
 * give its final answer and a code file was edited or written after the last
 * test, build, type check or lint command, it sends the agent back once with
 * a note to run the project's check. It does not run anything itself and does
 * not decide which check fits: the model reads that from AGENTS.md or the
 * project's files. It sends the agent back again only when there were new
 * edits since the last note, and at most MAX_NUDGES times in a prompt, so it
 * cannot loop. A project with no check gets one note and an honest answer.
 */

export const VERIFY_MESSAGE = "pi-desk:verify-gate";
export const MAX_NUDGES = 2;

/** Files whose change can break a build or a test. Docs and data are left alone. */
const CODE_EXT = /\.(py|ts|tsx|js|jsx|mjs|cjs|sh|swift|go|rs|java|kt|rb|c|h|cc|cpp|hpp|sql|vue|svelte)$/i;

/** Commands that check code. The same list the session miner (`pi-session-miner/mine.py`) counts, plus a few runners. */
const CHECK = new RegExp(
  String.raw`\b(pytest|vitest|jest|mocha|playwright|(npm|pnpm|yarn|bun)\s+(run\s+)?(test|build|lint|typecheck|check|verify)\b|` +
    String.raw`npx\s+(tsc|vitest|eslint|playwright|jest)|tsc\b|cargo\s+(test|build|check)|go\s+(test|build|vet)|make\b|` +
    String.raw`swift\s+(build|test)|xcodebuild|ruff|mypy|pyright|eslint|biome|no-mistakes|unittest|python3?\s+\S*test\S*\.py|(node|bun|deno\s+run|tsx)\s+\S*test\S*\.[cm]?[jt]s\b|` +
    String.raw`node\s+--test|deno\s+(test|check|lint)|mvn\s+\S*(test|verify|compile)|gradlew?\s+\S*(test|build|check)|shellcheck|bash\s+-n)`,
);

export function isCodeFile(path: unknown): boolean {
  return typeof path === "string" && CODE_EXT.test(path);
}

export function isCheckCommand(command: unknown): boolean {
  return typeof command === "string" && CHECK.test(command);
}

export function nudgeText(files: string[]): string {
  const shown = files.slice(0, 5).join(", ") + (files.length > 5 ? ` and ${files.length - 5} more` : "");
  return [
    `Before you answer: you changed code (${shown}) and no test, build, type check or lint has run since the last change.`,
    "Run the project's check now. Find it in AGENTS.md first, then in package.json scripts, Makefile, pyproject.toml or the like.",
    "If you changed behaviour or fixed a bug, add or update a test that covers it.",
    "Fix what fails, then give your final answer with what you ran and its result.",
    "If the project has no check, or you cannot run one, say that plainly in your answer instead.",
  ].join(" ");
}

export function registerVerifyGate(pi: ExtensionAPI): void {
  // One prompt's state. A continuation the gate asks for is the same prompt.
  let step = 0;
  let lastEdit = 0;
  let lastCheck = 0;
  let lastNudge = 0;
  let nudges = 0;
  let files = new Set<string>();

  pi.on("before_agent_start", () => {
    step = lastEdit = lastCheck = lastNudge = nudges = 0;
    files = new Set();
  });

  // tool_result fires only for calls that ran; blocked or denied calls do not count.
  pi.on("tool_result", (event) => {
    step += 1;
    const input = event.input as Record<string, unknown>;
    if ((event.toolName === "edit" || event.toolName === "write") && !event.isError && isCodeFile(input["path"])) {
      lastEdit = step;
      files.add(String(input["path"]).split("/").pop() ?? String(input["path"]));
    } else if (event.toolName === "bash" && isCheckCommand(input["command"])) {
      // A check that fails still counts: the agent saw the result.
      lastCheck = step;
    }
    return undefined;
  });

  pi.on("agent_before_settle", (event: AgentBeforeSettleEvent, ctx: ExtensionContext): AgentBeforeSettleEventResult | undefined => {
    if (event.outcome !== "completed" || ctx.signal?.aborted) return;
    if (lastEdit === 0 || lastCheck > lastEdit) return; // nothing changed, or checked since
    if (lastNudge >= lastEdit || nudges >= MAX_NUDGES) return; // already asked about these edits
    nudges += 1;
    lastNudge = step;
    return {
      entries: [...event.entries, { type: "custom_message", customType: VERIFY_MESSAGE, content: nudgeText([...files]), display: false }],
      continue: true,
    };
  });
}
